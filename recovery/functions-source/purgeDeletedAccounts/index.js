  const { onRequest } = require("firebase-functions/v2/https");
  const { defineSecret } = require("firebase-functions/params");
  // Usamos la API v2 de Cloud Functions para Firestore
  const { onDocumentCreated, onDocumentUpdated } = require("firebase-functions/v2/firestore");
  const { initializeApp } = require("firebase-admin/app");
  const { getFirestore, FieldValue, Timestamp } = require("firebase-admin/firestore");
  const { getAuth } = require("firebase-admin/auth");
  const { getStorage } = require("firebase-admin/storage");
  const { getMessaging } = require("firebase-admin/messaging");
  const { onCall, HttpsError } = require("firebase-functions/v2/https");
  const { onSchedule } = require("firebase-functions/v2/scheduler");
  const crypto = require("crypto");
  const PLATFORM_FEE_BPS = 2000; // 20%
  // ✅ 120 minutos (2 horas) de vida para las ofertas
  const OFFER_TTL_MINUTES = 120;
  const PRICE_PER_MINUTE_CENTS = 700; // MXN 7.00
  const STRIPE_MIN_MXN_AMOUNT_CENTS = 1000; // Minimo tecnico de Stripe en MXN (no tarifa por minuto)
  const ENABLE_PAYMENT_HOLD_BYPASS_FOR_TESTS = true;
  const ENABLE_CONNECT_BYPASS_FOR_TESTS = true;

  function asNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }

  function normalizeCurrency(value, fallback = "mxn") {
    const normalized = (value || "").toString().trim().toLowerCase();
    return normalized || fallback;
  }

  function applyStripeMinimumAmount(amountCents, currency = "mxn") {
    const normalizedAmount = Math.trunc(asNumber(amountCents));
    if (normalizedAmount <= 0) return 0;

    if (normalizeCurrency(currency) === "mxn" &&
        normalizedAmount < STRIPE_MIN_MXN_AMOUNT_CENTS) {
      return STRIPE_MIN_MXN_AMOUNT_CENTS;
    }
    return normalizedAmount;
  }

  function resolveSessionAmountCents(session = {}) {
    // [SECURE] Pricing Enforcer - Misma logica estricta que ofertas
    const pricePerMinute = PRICE_PER_MINUTE_CENTS;

    let durationMinutes = asNumber(session.durationMinutes || session.minMinutes || 0);
    
    if (durationMinutes <= 0) durationMinutes = 30;
    if (durationMinutes > 60) durationMinutes = 60; // TOPE DE SEGURIDAD (Hard Limit)

    return durationMinutes * pricePerMinute;
  }

  function resolveOfferAmountCents(offer = {}) {
    // [SECURE] Pricing Enforcer
    // 1. Tarifa fija del servidor ($7.00). Ignorar tarifas custom de la oferta/app.
    const pricePerMinute = PRICE_PER_MINUTE_CENTS; 

    // 2. Duración solicitada (Min 1, Max 60).
    // Si la oferta pide 1000 minutos, la recortamos a 60 para proteger el hold.
    let durationMinutes = asNumber(offer.durationMinutes || offer.minMinutes || 0);
    
    if (durationMinutes <= 0) durationMinutes = 30; // Default razonable
    if (durationMinutes > 60) durationMinutes = 60; // TOPE DE SEGURIDAD (Hard Limit)

    return durationMinutes * pricePerMinute;
  }

  function computeRealSeconds(session = {}) {
    // [SECURE UPDATE] Ignoramos 'realDurationSeconds' enviado por app para evitar fraude.
    // Solo usamos timestamps del servidor.

    const createdAt =
      session.createdAt && typeof session.createdAt.toDate === "function"
        ? session.createdAt.toDate()
        : null;
    const completedAt =
      session.completedAt && typeof session.completedAt.toDate === "function"
        ? session.completedAt.toDate()
        : null;
    if (createdAt && completedAt) {
      const diff = completedAt.getTime() - createdAt.getTime();
      if (diff > 0) {
        return Math.trunc(diff / 1000);
      }
    }
    return 0;
  }

  async function fetchPaymentIntentStatusSafe(stripe, paymentIntentId) {
    const piId = (paymentIntentId || "").toString().trim();
    if (!piId) return "";
    try {
      const pi = await stripe.paymentIntents.retrieve(piId);
      return (pi?.status || "").toString().trim();
    } catch (err) {
      const code = (err?.code || err?.raw?.code || "").toString().toLowerCase();
      if (code === "resource_missing") return "";
      throw err;
    }
  }

  async function getCompanionPayoutEligibility(companionId, stripe) {
    const uid = (companionId || "").toString().trim();
    if (!uid) {
      return { ok: false, reason: "missing_companion_id" };
    }

    const userRef = db.collection("users").doc(uid);
    const userSnap = await userRef.get();
    const user = userSnap.data() || {};

    const connectId = (
      user.stripeConnectAccountId ||
      user.stripeAccountId ||
      ""
    ).toString().trim();

    if (!connectId) {
      await userRef.set(
        {
          stripeConnectPayoutsEnabled: false,
          stripeConnectDetailsSubmitted: false,
          stripeConnectUpdatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      return { ok: false, reason: "missing_connect_account" };
    }

    const account = await stripe.accounts.retrieve(connectId);
    const payoutsEnabled = !!account?.payouts_enabled;
    const detailsSubmitted = !!account?.details_submitted;
    const chargesEnabled = !!account?.charges_enabled;

    await userRef.set(
      {
        stripeConnectPayoutsEnabled: payoutsEnabled,
        stripeConnectDetailsSubmitted: detailsSubmitted,
        stripeConnectChargesEnabled: chargesEnabled,
        stripeConnectUpdatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    if (!detailsSubmitted) {
      return {
        ok: false,
        reason: "details_incomplete",
        payoutsEnabled,
        detailsSubmitted,
      };
    }

    if (!payoutsEnabled) {
      return {
        ok: false,
        reason: "payouts_disabled",
        payoutsEnabled,
        detailsSubmitted,
      };
    }

    return {
      ok: true,
      reason: "ready",
      payoutsEnabled,
      detailsSubmitted,
      connectId,
    };
  }


  // Inicializar Firebase Admin
  initializeApp();
  const db = getFirestore();
  const auth = getAuth();
  const storage = getStorage();
  const messaging = getMessaging();
  const DELETION_GRACE_DAYS = 30;

  // 🔥 Se ejecuta cuando se crea una foto o video en la galería
  exports.onGalleryItemCreatedV2 = onDocumentCreated(
    "users/{uid}/gallery/{mediaId}",
    async (event) => {
      const snap = event.data;
      if (!snap) {
        console.log("No hay snapshot en el evento, se ignora.");
        return;
      }

      const data = snap.data();
      const params = event.params || {};
      const uid = params.uid;
      const mediaId = params.mediaId;

      console.log("Nuevo media en galería:", uid, mediaId, data);

      try {
        await snap.ref.update({
          status: "approved", // 👈 por ahora aprobamos todo
          moderatedAt: FieldValue.serverTimestamp(),
        });

        console.log("Media aprobado automáticamente:", uid, mediaId);
      } catch (err) {
        console.error("Error al actualizar el media:", err);
      }
    }
  );

  async function sendCallOfferPush({ speakerId, offerId, companionAlias }) {
    if (!speakerId) return;
    const userSnap = await db.collection("users").doc(speakerId).get();
    if (!userSnap.exists) return;
    const data = userSnap.data() || {};
    const tokens = Array.isArray(data.fcmTokens) ? data.fcmTokens : [];
    if (tokens.length === 0) return;

    const title = "Nueva solicitud de conversacion";
    const body = companionAlias
      ? `${companionAlias} quiere conversar contigo.`
      : "Alguien quiere conversar contigo.";

    const message = {
      tokens,
      data: {
        type: "call_offer",
        offerId: offerId || "",
        title,
        body,
      },
      android: {
        priority: "high",
      },
    };

    await messaging.sendEachForMulticast(message);
  }

  exports.notifyOfferPendingSpeaker = onDocumentUpdated(
    "offers/{offerId}",
    async (event) => {
      const before = event.data?.before?.data();
      const after = event.data?.after?.data();
      if (!before || !after) return;

      const beforeStatus = (before.status || "").toString();
      const afterStatus = (after.status || "").toString();
      if (beforeStatus === "pending_speaker" || afterStatus !== "pending_speaker") {
        return;
      }

      const speakerId =
        (after.pendingSpeakerId || after.speakerId || "").toString();
      const companionAlias =
        (after.pendingCompanionAlias || "Alguien").toString();

      await sendCallOfferPush({
        speakerId,
        offerId: event.params.offerId,
        companionAlias,
      });
    }
  );
  // ============================
  // PAYMENTS (STRIPE REAL): SetupIntent para guardar tarjeta del hablante
  // ============================
  const STRIPE_SECRET_KEY = defineSecret("STRIPE_SECRET_KEY");
  const STRIPE_PUBLISHABLE_KEY = defineSecret("STRIPE_PUBLISHABLE_KEY");
  const STRIPE_WEBHOOK_SECRET = defineSecret("STRIPE_WEBHOOK_SECRET");

  // Webhook Stripe: valida firma usando secretos de Secret Manager
  exports.stripeWebhook = onRequest(
    { region: "us-central1", secrets: [STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET] },
    async (req, res) => {
      const stripe = require("stripe")(STRIPE_SECRET_KEY.value());
      const sig = req.headers["stripe-signature"];
      let event;
      try {
        event = stripe.webhooks.constructEvent(
          req.rawBody,
          sig,
          STRIPE_WEBHOOK_SECRET.value()
        );
      } catch (err) {
        console.error("Webhook signature error:", err.message);
        return res.status(400).send(`Webhook Error: ${err.message}`);
      }
      console.log("Evento recibido de Stripe:", event.type, event.id);
      res.json({ received: true });
    }
  );

  const ZEGO_APP_ID = 1937707406;
  const ZEGO_SERVER_SECRET_HARDCODED = "7010a0484e2b894c21b0cd20348f841a";
  const ZEGO_TOKEN_EXPIRE_SECONDS = 60 * 60 * 2;

  // API version para ephemeral keys (usa una fija y estable)
  const EPHEMERAL_KEY_API_VERSION = "2023-10-16";

  function generateZegoToken04({
    appId,
    userId,
    secret,
    effectiveTimeInSeconds,
    payload = "",
  }) {
    const ctime = Math.floor(Date.now() / 1000);
    const expire = ctime + effectiveTimeInSeconds;
    const nonce = Math.floor(Math.random() * 2147483647);

    const tokenInfo = {
      app_id: appId,
      user_id: userId,
      nonce,
      ctime,
      expire,
      payload,
    };

    const tokenInfoStr = JSON.stringify(tokenInfo);
    const tokenInfoBuffer = Buffer.from(tokenInfoStr);
    const signature = crypto
      .createHmac("sha256", secret)
      .update(tokenInfoBuffer)
      .digest();
    const signatureLengthBuffer = Buffer.alloc(2);
    signatureLengthBuffer.writeUInt16BE(signature.length, 0);

    const tokenBuffer = Buffer.concat([
      signatureLengthBuffer,
      signature,
      tokenInfoBuffer,
    ]);

    return {
      token: `04${tokenBuffer.toString("base64")}`,
      expireAtMs: expire * 1000,
    };
  }

  async function deleteByQuery(query, batchSize = 400) {
    let snap = await query.limit(batchSize).get();
    while (!snap.empty) {
      const batch = db.batch();
      snap.docs.forEach((doc) => batch.delete(doc.ref));
      await batch.commit();
      snap = await query.limit(batchSize).get();
    }
  }

  async function deleteUserData(uid) {
    const userRef = db.collection("users").doc(uid);

    await deleteByQuery(userRef.collection("gallery"));
    await deleteByQuery(userRef.collection("payments"));

    await deleteByQuery(db.collection("offers").where("speakerId", "==", uid));
    await deleteByQuery(db.collection("offers").where("companionId", "==", uid));

    await deleteByQuery(db.collection("sessions").where("speakerId", "==", uid));
    await deleteByQuery(db.collection("sessions").where("companionId", "==", uid));
    await deleteByQuery(db.collection("sessions").where("participants", "array-contains", uid));

    await deleteByQuery(db.collection("reports").where("reporterUid", "==", uid));
    await deleteByQuery(db.collection("reports").where("reportedUid", "==", uid));
    await deleteByQuery(db.collection("support_messages").where("uid", "==", uid));

    try {
      await storage.bucket().deleteFiles({ prefix: `users/${uid}/` });
    } catch (err) {
      console.log("Storage delete error:", err?.message || err);
    }

    await userRef.delete();

    try {
      await auth.deleteUser(uid);
    } catch (err) {
      if (err?.code !== "auth/user-not-found") {
        console.log("Auth delete error:", err?.message || err);
      }
    }
  }

  exports.zego_generateToken = onCall(
    {
      region: "us-central1",
    },
    async (request) => {
      if (!request.auth) {
        throw new HttpsError("unauthenticated", "Auth requerida.");
      }

      const requestedUserId = (request.data?.userId || "").toString().trim();
      const userId = requestedUserId || request.auth.uid;

      if (userId !== request.auth.uid) {
        throw new HttpsError(
          "permission-denied",
          "No puedes generar token para otro usuario."
        );
      }

      if (!userId) {
        throw new HttpsError("invalid-argument", "userId requerido.");
      }

      const { token, expireAtMs } = generateZegoToken04({
        appId: ZEGO_APP_ID,
        userId,
        secret: ZEGO_SERVER_SECRET_HARDCODED,
        effectiveTimeInSeconds: ZEGO_TOKEN_EXPIRE_SECONDS,
        payload: "",
      });

      console.log("zego_generateToken response", {
        userId,
        token,
        expireAtMs,
      });

      return {
        token,
        expireAtMs,
      };
    }
  );

  exports.adminBootstrapSetAdmin = onCall(
    {
      region: "us-central1",
      secrets: ["ADMIN_BOOTSTRAP_SECRET"],
    },
    async (request) => {
      const uid = request.auth?.uid;
      if (!uid) {
        throw new HttpsError("unauthenticated", "Auth requerida.");
      }

      const providedSecret = (request.data?.secret || "").toString().trim();
      const expectedSecret = (process.env.ADMIN_BOOTSTRAP_SECRET || "").toString().trim();
      if (!providedSecret || providedSecret !== expectedSecret) {
        throw new HttpsError(
          "permission-denied",
          "Secret invalido o ausente."
        );
      }

      const claims = { role: "super_admin", super_admin: true };
      await auth.setCustomUserClaims(uid, claims);

      await db.collection("admin_audit").add({
        ts: FieldValue.serverTimestamp(),
        action: "BOOTSTRAP_SET_ADMIN",
        actorUid: uid,
        targetUid: uid,
        roleGranted: "super_admin",
      });

      return { ok: true, uid, role: "super_admin" };
    }
  );

  // Limpia ofertas expiradas (30 minutos).
  exports.cleanupExpiredOffers = onSchedule(
    { schedule: "every 5 minutes", region: "us-central1" },
    async () => {
      const cutoff = new Date(Date.now() - OFFER_TTL_MINUTES * 60 * 1000);
      const query = db
        .collection("offers")
        .where("status", "in", ["active", "payment_required", "pending_speaker"])
        .where("createdAt", "<=", cutoff)
        .limit(500);

      const snap = await query.get();
      if (snap.empty) return;

      const batch = db.batch();
      snap.docs.forEach((doc) => batch.delete(doc.ref));
      await batch.commit();
    }
  );

  // ZOMBIE CLEANER: Libera dinero de ofertas que fallaron al iniciar sesión (15 min)
  exports.cleanupOrphanedAuthorizedOffers = onSchedule(
    { schedule: "every 10 minutes", region: "us-central1", secrets: [STRIPE_SECRET_KEY] },
    async () => {
       const CUTOFF_MINUTES = 15;
       const now = Date.now();
       const cutoff = Timestamp.fromDate(new Date(now - CUTOFF_MINUTES * 60 * 1000));
       
       // Buscamos ofertas con hold autorizado antiguo
       // (status active o pending_speaker significa que NO se completó el flujo a 'used')
       const query = db.collection("offers")
         .where("holdAuthorizedAt", "<=", cutoff)
         .where("status", "in", ["active", "pending_speaker"])
         .limit(100);

       const snap = await query.get();
       if (snap.empty) return;

       console.log(`[ZombieCleanup] Analizando ${snap.size} ofertas con hold antiguo.`);
       
       const stripe = require("stripe")(STRIPE_SECRET_KEY.value());
       const batch = db.batch();
       let count = 0;

       for (const doc of snap.docs) {
          const data = doc.data();
          
          // Doble chequeo de seguridad: si tiene session ID, NO lo tocamos (se usó bien pero status quedó raro?)
          if (data.lastSessionId) continue;
          
          const piId = data.holdPaymentIntentId;
          if (!piId) continue;

          console.log(`[ZombieCleanup] Cancelando Hold ${piId} de oferta ${doc.id}`);

          try {
             // Intentamos cancelar en Stripe
             await stripe.paymentIntents.cancel(piId);
          } catch (e) {
             // Si ya estaba cancelada o falló, igual limpiamos la DB para no procesar de nuevo
             console.log(`[ZombieCleanup] Stripe cancel error (ignorable): ${e.message}`);
          }

          // Limpiamos los campos de cobro de la oferta
          batch.update(doc.ref, {
             holdPaymentIntentId: FieldValue.delete(),
             holdPaymentIntentStatus: "cancelled_by_zombie_cleaner",
             holdAmountCents: FieldValue.delete(),
             holdAuthorizedAt: FieldValue.delete(),
             // Si estaba pending_speaker y falló todo, la liberamos a 'active' para que otra persona intente
             status: "active", 
             pendingSpeakerId: FieldValue.delete(),
             pendingCompanionId: FieldValue.delete(),
             updatedAt: FieldValue.serverTimestamp()
          });
          count++;
       }

       if (count > 0) {
          await batch.commit();
          console.log(`[ZombieCleanup] ${count} holds liberados.`);
       }
    }
  );

  // Watchdog de inactividad de sesiones (3 minutos) - Version Estricta Independiente
  exports.sessions_inactivityWatchdog = onSchedule(
    { schedule: "every 3 minutes", region: "us-central1" },
    async (event) => {
      const INACTIVITY_LIMIT_MINUTES = 3; 
      const now = Date.now();
      const cutoff = new Date(now - INACTIVITY_LIMIT_MINUTES * 60 * 1000);

      // Buscamos inactivos por ambos lados de forma independiente
      const querySpeakers = db.collection("sessions")
        .where("status", "==", "active")
        .where("speakerLastHeartbeatAt", "<=", cutoff)
        .limit(50);

      const queryCompanions = db.collection("sessions")
        .where("status", "==", "active")
        .where("companionLastHeartbeatAt", "<=", cutoff)
        .limit(50);

      // Legacy fallback: si existen sesiones viejas sin campos nuevos, las atrapamos con el general
      const queryLegacy = db.collection("sessions")
        .where("status", "==", "active")
        .where("lastHeartbeatAt", "<=", cutoff)
        .limit(50);

      const [snapS, snapC, snapL] = await Promise.all([
        querySpeakers.get(), 
        queryCompanions.get(),
        queryLegacy.get()
      ]);

      const docsMap = new Map();
      snapS.docs.forEach(d => docsMap.set(d.id, d));
      snapC.docs.forEach(d => docsMap.set(d.id, d));
      snapL.docs.forEach(d => docsMap.set(d.id, d));

      if (docsMap.size === 0) return;

      console.log(`[Watchdog] Analizando ${docsMap.size} sesiones potencialmente inactivas.`);

      const batch = db.batch();
      let count = 0;

      for (const [id, doc] of docsMap) {
        const data = doc.data();
        
        // Logica de Justicia: ¿Cuándo terminó REALMENTE la sesión?
        // El fin real fue cuando el PRIMERO de los dos dejó de responder.
        
        const sHb = data.speakerLastHeartbeatAt;
        const cHb = data.companionLastHeartbeatAt;
        const lHb = data.lastHeartbeatAt;

        let effectiveEnd;

        if (sHb && cHb) {
           // Si tenemos ambos latidos independientes, el fin es el más antiguo (el primero que murió)
           const sDate = sHb.toDate();
           const cDate = cHb.toDate();
           effectiveEnd = sDate < cDate ? sDate : cDate;
        } else {
           // Fallback Legacy: Si faltan datos nuevos, usamos el latido general o el cutoff
           effectiveEnd = lHb ? lHb.toDate() : cutoff;
        }

        // Safety: Si por alguna razón el calculo da muy viejo (antes del inicio),
        // respetamos el inicio para no romper validaciones.
        // Pero Stripe cobros se encarga de eso (si dura 0 libera).
        
        batch.update(doc.ref, {
          status: "completed",
          completedAt: Timestamp.fromDate(effectiveEnd),
          endedBy: "watchdog_strict",
          updatedAt: FieldValue.serverTimestamp(),
        });
        count++;
      }

      if (count > 0) {
        await batch.commit();
        console.log(`[Watchdog] Cerradas estrictamente ${count} sesiones.`);
      }
    }
  );

  exports.requestAccountDeletion = onCall(
    { region: "us-central1" },
    async (request) => {
      if (!request.auth) {
        throw new HttpsError("unauthenticated", "Auth requerida.");
      }

      const uid = request.auth.uid;
      const scheduledAt = Timestamp.fromDate(
        new Date(Date.now() + DELETION_GRACE_DAYS * 24 * 60 * 60 * 1000)
      );

      await db.collection("users").doc(uid).set(
        {
          deletionRequestedAt: FieldValue.serverTimestamp(),
          deletionScheduledAt: scheduledAt,
          deletionStatus: "pending",
        },
        { merge: true }
      );

      return { scheduledAt: scheduledAt.toDate().toISOString() };
    }
  );

  exports.purgeDeletedAccounts = onSchedule(
    { schedule: "every day 02:00", region: "us-central1" },
    async () => {
      const now = Timestamp.fromDate(new Date());
      const query = db
        .collection("users")
        .where("deletionStatus", "==", "pending")
        .where("deletionScheduledAt", "<=", now)
        .limit(25);

      let snap = await query.get();
      while (!snap.empty) {
        for (const doc of snap.docs) {
          const uid = doc.id;
          await deleteUserData(uid);
        }
        snap = await query.get();
      }
    }
  );

  exports.payments_prepareSetupIntent = onCall(
    {
      region: "us-central1",
      secrets: [STRIPE_SECRET_KEY, STRIPE_PUBLISHABLE_KEY],
    },
    async (request) => {
      try {
        if (!request.auth) {
          throw new HttpsError("unauthenticated", "Auth requerida.");
        }
        const uid = request.auth.uid;
        const userRef = db.collection("users").doc(uid);
        const userSnap = await userRef.get();
        const user = userSnap.data() || {};
        const stripe = require("stripe")(STRIPE_SECRET_KEY.value());
        // 1) Crear/obtener Customer
        const createAndPersistCustomer = async () => {
          const customer = await stripe.customers.create({
            metadata: { firebaseUid: uid },
          });
          const newCustomerId = customer.id;
          await userRef.set(
            {
              stripeCustomerId: newCustomerId,
              stripeUpdatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
          return newCustomerId;
        };

        let customerId = (user.stripeCustomerId || "").trim();
        if (!customerId) {
          customerId = await createAndPersistCustomer();
        } else {
          try {
            const existing = await stripe.customers.retrieve(customerId);
            if (existing?.deleted === true) {
              customerId = await createAndPersistCustomer();
            }
          } catch (e) {
            const msg = (e?.message || "").toString().toLowerCase();
            const code = (e?.code || e?.raw?.code || "").toString().toLowerCase();
            const param = (e?.param || e?.raw?.param || "").toString().toLowerCase();
            const isNoSuchCustomer =
              msg.includes("no such customer") ||
              (code === "resource_missing" && (!param || param === "customer"));

            if (!isNoSuchCustomer) {
              throw e;
            }

            console.warn(
              `[payments_prepareSetupIntent] stale stripeCustomerId detected for uid=${uid}. Recreating customer.`
            );
            customerId = await createAndPersistCustomer();
          }
        }
        // 2) Ephemeral Key (necesaria para PaymentSheet en mobile)
        const ephemeralKey = await stripe.ephemeralKeys.create(
          { customer: customerId },
          { apiVersion: EPHEMERAL_KEY_API_VERSION }
        );
        // 3) SetupIntent (guardar metodo de pago para cobros futuros)
        const setupIntent = await stripe.setupIntents.create({
          customer: customerId,
          usage: "off_session",
          payment_method_types: ["card"],
        });
        return {
          customerId,
          ephemeralKeySecret: ephemeralKey.secret,
          setupIntentClientSecret: setupIntent.client_secret,
          publishableKey: STRIPE_PUBLISHABLE_KEY.value(),
        };
      } catch (err) {
        if (err instanceof HttpsError) throw err;
        console.error("payments_prepareSetupIntent error", {
          message: err?.message,
          type: err?.type,
          code: err?.code,
          rawType: err?.rawType,
          statusCode: err?.statusCode,
          param: err?.param,
        });
        const safeMessage = (err?.message || "Error preparando SetupIntent.")
          .toString()
          .slice(0, 400);
        throw new HttpsError("internal", safeMessage);
      }
    }
  );
  exports.payments_finalizeSetupIntent = onCall(
    {
      region: "us-central1",
      secrets: [STRIPE_SECRET_KEY],
    },
    async (request) => {
      try {
        if (!request.auth) {
          throw new HttpsError("unauthenticated", "Auth requerida.");
        }
        const uid = request.auth.uid;
        const setupIntentClientSecret = (request.data?.setupIntentClientSecret || "").trim();
        if (!setupIntentClientSecret) {
          throw new HttpsError("invalid-argument", "setupIntentClientSecret requerido.");
        }
        // Extraer el setupIntentId del client secret: "seti_123_secret_abc" -> "seti_123"
        const setupIntentId = setupIntentClientSecret.split("_secret_")[0];
        const userRef = db.collection("users").doc(uid);
        const userSnap = await userRef.get();
        const user = userSnap.data() || {};
        const customerId = (user.stripeCustomerId || "").trim();
        if (!customerId) {
          throw new HttpsError("failed-precondition", "stripeCustomerId no existe en el usuario.");
        }
        const stripe = require("stripe")(STRIPE_SECRET_KEY.value());
        // 1) Obtener el SetupIntent ya confirmado
        const si = await stripe.setupIntents.retrieve(setupIntentId);
        const paymentMethodId = typeof si.payment_method === "string" ? si.payment_method : si.payment_method?.id;
        if (!paymentMethodId) {
          throw new HttpsError("failed-precondition", "El SetupIntent no tiene payment_method.");
        }
        // 2) Asegurar que el PM esta ligado al customer (normalmente ya lo esta)
        // y ponerlo como default para invoice/charges.
        await stripe.customers.update(customerId, {
          invoice_settings: { default_payment_method: paymentMethodId },
        });
        // 3) Leer detalles del payment method para brand/last4
        const pm = await stripe.paymentMethods.retrieve(paymentMethodId);
        const brand = pm?.card?.brand || null;
        const last4 = pm?.card?.last4 || null;
        // 4) Guardar en Firestore para tu UI
        await userRef.set(
          {
            stripeDefaultPaymentMethodId: paymentMethodId,
            stripeDefaultPmBrand: brand,
            stripeDefaultPmLast4: last4,
            stripeUpdatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        return { ok: true, paymentMethodId, brand, last4 };
      } catch (err) {
        if (err instanceof HttpsError) throw err;
        console.error("payments_finalizeSetupIntent error", {
          message: err?.message,
          type: err?.type,
          code: err?.code,
          rawType: err?.rawType,
          statusCode: err?.statusCode,
          param: err?.param,
        });
        const safeMessage = (err?.message || "Error finalizando SetupIntent.")
          .toString()
          .slice(0, 400);
        throw new HttpsError("internal", safeMessage);
      }
    }
  );
  exports.payments_detachDefaultPaymentMethod = onCall(
    {
      region: "us-central1",
      secrets: [STRIPE_SECRET_KEY],
    },
    async (request) => {
      if (!request.auth) {
        throw new HttpsError("unauthenticated", "Auth requerida.");
      }

      const uid = request.auth.uid;
      const userRef = db.collection("users").doc(uid);
      const userSnap = await userRef.get();
      const user = userSnap.data() || {};
      const customerId = (user.stripeCustomerId || "").toString().trim();
      const stripe = require("stripe")(STRIPE_SECRET_KEY.value());

      const clearDefaultPaymentMethodFields = async () => {
        await userRef.set(
          {
            stripeDefaultPaymentMethodId: FieldValue.delete(),
            stripeDefaultPmBrand: FieldValue.delete(),
            stripeDefaultPmLast4: FieldValue.delete(),
            stripeUpdatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      };

      try {
        if (!customerId) {
          await clearDefaultPaymentMethodFields();
          return { ok: true, alreadyEmpty: true, reason: "missing_customer" };
        }

        // Si guardamos el PM id en Firestore, lo usamos directo.
        let pmId = (user.stripeDefaultPaymentMethodId || "").toString().trim();

        // Si no esta guardado (compat), intentamos leerlo desde Stripe.
        if (!pmId) {
          try {
            const customer = await stripe.customers.retrieve(customerId);
            const defaultPm = customer?.invoice_settings?.default_payment_method;
            pmId = typeof defaultPm === "string" ? defaultPm : defaultPm?.id;
          } catch (err) {
            const errCode = (err?.code || "").toString().trim();
            if (errCode === "resource_missing") {
              await clearDefaultPaymentMethodFields();
              return { ok: true, alreadyEmpty: true, reason: "customer_missing" };
            }
            throw err;
          }
        }

        if (!pmId) {
          await clearDefaultPaymentMethodFields();
          return { ok: true, alreadyEmpty: true };
        }

        // 1) Quitar default del customer. Si el customer ya no existe, continuamos.
        try {
          await stripe.customers.update(customerId, {
            invoice_settings: { default_payment_method: null },
          });
        } catch (err) {
          const errCode = (err?.code || "").toString().trim();
          if (errCode !== "resource_missing") throw err;
        }

        // 2) Detach del customer. Si el PM no existe o ya esta detach, continuamos.
        try {
          await stripe.paymentMethods.detach(pmId);
        } catch (err) {
          const errCode = (err?.code || "").toString().trim();
          const errMessage = (err?.message || "").toString().toLowerCase();
          const isMissing = errCode === "resource_missing";
          const isAlreadyDetached =
            errCode === "payment_method_unexpected_state" &&
            errMessage.includes("already detached");
          if (!isMissing && !isAlreadyDetached) throw err;
        }

        await clearDefaultPaymentMethodFields();
        return { ok: true, detached: true, paymentMethodId: pmId };
      } catch (err) {
        if (err instanceof HttpsError) throw err;
        console.error("payments_detachDefaultPaymentMethod error", {
          message: err?.message,
          type: err?.type,
          code: err?.code,
          rawType: err?.rawType,
          statusCode: err?.statusCode,
          param: err?.param,
        });
        const safeMessage = (err?.message || "Error removiendo metodo de pago.")
          .toString()
          .slice(0, 400);
        throw new HttpsError("internal", safeMessage);
      }
    }
  );

  exports.payments_authorizeSessionHold = onCall(
    { region: "us-central1", secrets: [STRIPE_SECRET_KEY] },
    async (request) => {
      if (!request.auth) {
        throw new HttpsError("unauthenticated", "Auth requerida.");
      }

      const uid = request.auth.uid;
      const sessionId = (request.data?.sessionId || "").toString().trim();
      if (!sessionId) throw new HttpsError("invalid-argument", "Falta sessionId.");

      const sessionRef = db.collection("sessions").doc(sessionId);
      const sessionSnap = await sessionRef.get();
      if (!sessionSnap.exists) throw new HttpsError("not-found", "Sesion no existe.");

      const session = sessionSnap.data() || {};

      // Solo el hablante puede autorizar el hold
      const speakerId = (session.speakerId || "").toString();
      if (speakerId !== uid) {
        throw new HttpsError("permission-denied", "Solo el hablante puede autorizar el hold.");
      }

      const stripe = require("stripe")(STRIPE_SECRET_KEY.value());

      // Si ya existe, no recrear
      const existingPi = (session.paymentIntentId || "").toString().trim();
      if (existingPi) {
        const persistedStatus = (session.paymentIntentStatus || "").toString().trim();
        let status = persistedStatus;
        const stripeStatus = await fetchPaymentIntentStatusSafe(stripe, existingPi);
        if (stripeStatus) status = stripeStatus;

        if (status === "requires_capture") {
          if (status !== persistedStatus) {
            await sessionRef.set(
              {
                paymentIntentStatus: status,
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
          }
          return {
            ok: true,
            already: true,
            paymentIntentId: existingPi,
            status,
            holdAmountCents: asNumber(session.holdAmountCents || 0),
            holdCurrency: normalizeCurrency(session.holdCurrency || "mxn"),
          };
        }

        // Hold viejo/invalido: limpiamos para forzar una nueva autorizacion real.
        await sessionRef.set(
          {
            paymentIntentId: FieldValue.delete(),
            paymentIntentStatus: FieldValue.delete(),
            holdAmountCents: FieldValue.delete(),
            holdCurrency: FieldValue.delete(),
            holdAuthorizedAt: FieldValue.delete(),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }

      const refreshedSessionSnap = await sessionRef.get();
      const refreshedSession = refreshedSessionSnap.data() || {};
      const existingPiAfterCleanup =
        (refreshedSession.paymentIntentId || "").toString().trim();
      if (existingPiAfterCleanup) {
        return {
          ok: true,
          already: true,
          paymentIntentId: existingPiAfterCleanup,
          status: (refreshedSession.paymentIntentStatus || "").toString().trim(),
          holdAmountCents: asNumber(refreshedSession.holdAmountCents || 0),
          holdCurrency: normalizeCurrency(refreshedSession.holdCurrency || "mxn"),
        };
      }

      // Monto fijo de la sesion
      const currency = "mxn";
      const amountCents = applyStripeMinimumAmount(
        resolveSessionAmountCents(session),
        currency
      );
      if (!amountCents || amountCents <= 0) {
        throw new HttpsError("failed-precondition", "La sesion no tiene priceCents valido.");
      }

      // Metodo del hablante
      const userSnap = await db.collection("users").doc(uid).get();
      const user = userSnap.data() || {};
      const customerId = (user.stripeCustomerId || "").toString().trim();
      const pmId = (user.stripeDefaultPaymentMethodId || "").toString().trim();

      if (!customerId || !pmId) {
        throw new HttpsError("failed-precondition", "El hablante no tiene metodo de pago listo.");
      }

      try {
        const pi = await stripe.paymentIntents.create(
          {
            amount: amountCents,
            currency,
            customer: customerId,
            payment_method: pmId,
            confirm: true,
            off_session: true,
            capture_method: "manual", // HOLD
            description: `Lissen hold - session ${sessionId}`,
            metadata: { sessionId, speakerId: uid },
          },
          { idempotencyKey: `session_hold_${sessionId}` }
        );

        await sessionRef.set(
          {
            paymentIntentId: pi.id,
            paymentIntentStatus: pi.status,
            holdAmountCents: amountCents,
            holdCurrency: currency,
            holdAuthorizedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );

        return {
          ok: true,
          paymentIntentId: pi.id,
          status: pi.status,
          holdAmountCents: amountCents,
          holdCurrency: currency,
        };
      } catch (err) {
        const msg =
          (err && err.raw && err.raw.message) ? err.raw.message : (err?.message || String(err));
        throw new HttpsError("failed-precondition", `Hold fallo: ${msg}`);
      }
    }
  );

  // ============================================================
  // PAYMENTS (STRIPE REAL): HOLD al aceptar una oferta (SIN crear sesion si falla)
  // ============================================================
  exports.payments_authorizeOfferHold = onCall(
    { region: "us-central1", secrets: [STRIPE_SECRET_KEY] },
    async (request) => {
      if (!request.auth) {
        throw new HttpsError("unauthenticated", "Auth requerida.");
      }

      const uid = request.auth.uid;
      const offerId = (request.data?.offerId || "").toString().trim();
      const sessionId = (request.data?.sessionId || "").toString().trim();

      if (!offerId) throw new HttpsError("invalid-argument", "Falta offerId.");
      if (!sessionId) throw new HttpsError("invalid-argument", "Falta sessionId.");

      const offerRef = db.collection("offers").doc(offerId);
      const offerSnap = await offerRef.get();
      if (!offerSnap.exists) throw new HttpsError("not-found", "Oferta no existe.");

      const offer = offerSnap.data() || {};

      // Solo el hablante puede autorizar el hold
      const speakerId = (offer.speakerId || "").toString();
      if (speakerId !== uid) {
        throw new HttpsError(
          "permission-denied",
          "Solo el hablante puede autorizar el hold."
        );
      }

      // Debe estar pendiente (si ya esta usada, regresamos info)
      const status = (offer.status || "active").toString();
      const existingSession = (offer.lastSessionId || "").toString().trim();
      if (status === "used" && existingSession) {
        return { ok: true, alreadyUsed: true, sessionId: existingSession };
      }

      if (status !== "pending_speaker") {
        throw new HttpsError(
          "failed-precondition",
          "La oferta no esta en estado pending_speaker."
        );
      }

      const pendingCompanionId = (offer.pendingCompanionId || "").toString().trim();
      if (!pendingCompanionId) {
        throw new HttpsError(
          "failed-precondition",
          "La oferta no tiene pendingCompanionId."
        );
      }

      if (ENABLE_PAYMENT_HOLD_BYPASS_FOR_TESTS) {
        await offerRef.set(
          {
            reservedSessionId: sessionId,
            holdPaymentIntentId: FieldValue.delete(),
            holdPaymentIntentStatus: "bypassed_no_hold",
            holdAmountCents: FieldValue.delete(),
            holdCurrency: FieldValue.delete(),
            holdAuthorizedAt: FieldValue.delete(),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );

        return {
          ok: true,
          reservedSessionId: sessionId,
          paymentIntentId: "",
          status: "bypassed_no_hold",
          holdAmountCents: 0,
          holdCurrency: normalizeCurrency(offer.currency || "mxn"),
          bypassed: true,
        };
      }

      const stripe = require("stripe")(STRIPE_SECRET_KEY.value());

      const companionPayoutEligibility = await getCompanionPayoutEligibility(
        pendingCompanionId,
        stripe
      );
      if (!companionPayoutEligibility.ok) {
        const reason = (companionPayoutEligibility.reason || "unknown").toString();
        throw new HttpsError(
          "failed-precondition",
          `La escucha no puede cobrar en Stripe (${reason}). Debe completar o habilitar su cuenta de cobro antes de tomar ofertas.`
        );
      }

      // Si ya hay un hold creado para esta oferta, no recrear
      const existingPi = (offer.holdPaymentIntentId || "").toString().trim();
      if (existingPi) {
        const persistedStatus = (offer.holdPaymentIntentStatus || "").toString().trim();
        let status = persistedStatus;
        const stripeStatus = await fetchPaymentIntentStatusSafe(stripe, existingPi);
        if (stripeStatus) status = stripeStatus;

        if (status === "requires_capture") {
          if (status !== persistedStatus) {
            await offerRef.set(
              {
                holdPaymentIntentStatus: status,
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
          }
          return {
            ok: true,
            already: true,
            paymentIntentId: existingPi,
            reservedSessionId: (offer.reservedSessionId || "").toString().trim() || sessionId,
            status,
            holdAmountCents: asNumber(offer.holdAmountCents || 0),
            holdCurrency: normalizeCurrency(offer.holdCurrency || offer.currency || "mxn"),
          };
        }

        // Hold viejo/invalido: limpiamos y continuamos para forzar autorizacion real.
        await offerRef.set(
          {
            holdPaymentIntentId: FieldValue.delete(),
            holdPaymentIntentStatus: FieldValue.delete(),
            holdAmountCents: FieldValue.delete(),
            holdCurrency: FieldValue.delete(),
            holdAuthorizedAt: FieldValue.delete(),
            reservedSessionId: FieldValue.delete(),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }

      // Currency: usamos el de la oferta o MXN por defecto.
      const currency = normalizeCurrency(offer.currency || "mxn");

      // Monto fijo de la oferta
      const amountCents = applyStripeMinimumAmount(
        resolveOfferAmountCents(offer),
        currency
      );

      if (!amountCents || amountCents <= 0) {
        throw new HttpsError(
          "failed-precondition",
          "La oferta no tiene un monto valido (priceCents/totalMinAmountCents)."
        );
      }

      // Metodo del hablante
      const userSnap = await db.collection("users").doc(uid).get();
      const user = userSnap.data() || {};
      const customerId = (user.stripeCustomerId || "").toString().trim();
      const pmId = (user.stripeDefaultPaymentMethodId || "").toString().trim();

      if (!customerId || !pmId) {
        throw new HttpsError(
          "failed-precondition",
          "El hablante no tiene metodo de pago listo."
        );
      }

      const refreshedOfferSnap = await offerRef.get();
      const refreshedOffer = refreshedOfferSnap.data() || {};
      const existingPiAfterCleanup =
        (refreshedOffer.holdPaymentIntentId || "").toString().trim();
      if (existingPiAfterCleanup) {
        return {
          ok: true,
          already: true,
          paymentIntentId: existingPiAfterCleanup,
          reservedSessionId:
            (refreshedOffer.reservedSessionId || "").toString().trim() || sessionId,
          status: (refreshedOffer.holdPaymentIntentStatus || "").toString().trim(),
          holdAmountCents: asNumber(refreshedOffer.holdAmountCents || 0),
          holdCurrency: normalizeCurrency(
            refreshedOffer.holdCurrency || refreshedOffer.currency || "mxn"
          ),
        };
      }

      try {
        const pi = await stripe.paymentIntents.create(
          {
            amount: amountCents,
            currency,
            customer: customerId,
            payment_method: pmId,
            confirm: true,
            off_session: true,
            capture_method: "manual", // HOLD
            description: `Lissen hold - offer ${offerId}`,
            metadata: {
              offerId,
              reservedSessionId: sessionId,
              speakerId: uid,
              companionId: pendingCompanionId,
            },
          },
          { idempotencyKey: `offer_hold_${offerId}` }
        );

        const offerSnap2 = await offerRef.get();
        const offer2 = offerSnap2.data() || {};
        const status2 = (offer2.status || "active").toString();
        const pendingCompanionId2 = (offer2.pendingCompanionId || "").toString().trim();
        const lastSessionId2 = (offer2.lastSessionId || "").toString().trim();
        const existingHold2 = (offer2.holdPaymentIntentId || "").toString().trim();

        if (existingHold2 && existingHold2 !== pi.id) {
          await stripe.paymentIntents.cancel(pi.id);
          return {
            ok: true,
            already: true,
            paymentIntentId: existingHold2,
            reservedSessionId: (offer2.reservedSessionId || "").toString().trim() || sessionId,
            status: (offer2.holdPaymentIntentStatus || "").toString().trim(),
            holdAmountCents: asNumber(offer2.holdAmountCents || 0),
            holdCurrency: normalizeCurrency(offer2.holdCurrency || offer2.currency || currency),
          };
        }

        if (status2 !== "pending_speaker" ||
            !pendingCompanionId2 ||
            pendingCompanionId2 !== pendingCompanionId ||
            lastSessionId2) {
          await stripe.paymentIntents.cancel(pi.id);
          throw new HttpsError(
            "failed-precondition",
            "La oferta ya no esta disponible para hold."
          );
        }

        await offerRef.set(
          {
            holdPaymentIntentId: pi.id,
            holdPaymentIntentStatus: pi.status,
            holdAmountCents: amountCents,
            holdCurrency: currency,
            holdAuthorizedAt: FieldValue.serverTimestamp(),
            reservedSessionId: sessionId,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );

        return {
          ok: true,
          paymentIntentId: pi.id,
          status: pi.status,
          reservedSessionId: sessionId,
          holdAmountCents: amountCents,
          holdCurrency: currency,
        };
      } catch (err) {
        const msg =
          err && err.raw && err.raw.message
            ? err.raw.message
            : err?.message || String(err);
        throw new HttpsError("failed-precondition", `Hold fallo: ${msg}`);
      }
    }
  );

// ============================================================
  // COMPANION: TOMAR OFERTA CON VALIDACION SERVER-SIDE DE PAYOUT
  // ============================================================
  exports.companion_takeOffer = onCall(
    { region: "us-central1", secrets: [STRIPE_SECRET_KEY] },
    async (request) => {
      if (!request.auth) throw new HttpsError("unauthenticated", "Auth requerida.");

      const uid = request.auth.uid;
      const offerId = (request.data?.offerId || "").toString().trim();
      const currentUserAlias = (request.data?.currentUserAlias || "").toString().trim();
      const currentUserPhotoUrl = (request.data?.currentUserPhotoUrl || "").toString().trim() || null;

      if (!offerId) throw new HttpsError("invalid-argument", "Falta offerId.");
      if (!currentUserAlias) throw new HttpsError("invalid-argument", "Falta currentUserAlias.");

      if (!ENABLE_CONNECT_BYPASS_FOR_TESTS) {
        // Verificar eligibilidad de payout en Stripe ANTES de tomar la oferta.
        // Esto tambien actualiza stripeConnectPayoutsEnabled en Firestore.
        const stripe = require("stripe")(STRIPE_SECRET_KEY.value());
        const eligibility = await getCompanionPayoutEligibility(uid, stripe);
        if (!eligibility.ok) {
          const reason = (eligibility.reason || "unknown").toString();
          const messages = {
            missing_connect_account: "Debes conectar tu cuenta de Stripe para tomar ofertas.",
            details_incomplete: "Tu cuenta de Stripe aun no termina la verificacion. Completa el registro.",
            payouts_disabled: "Tu cuenta de cobro esta inhabilitada en Stripe. Abre el panel de Stripe para activarla.",
          };
          throw new HttpsError(
            "failed-precondition",
            messages[reason] || "Tu cuenta de cobro no esta lista para recibir pagos."
          );
        }
      }

      const offerRef = db.collection("offers").doc(offerId);

      await db.runTransaction(async (tx) => {
        const offerSnap = await tx.get(offerRef);
        if (!offerSnap.exists) throw new HttpsError("not-found", "La oferta ya no existe.");

        const data = offerSnap.data() || {};
        const status = (data.status || "active").toString();
        const offerSpeakerId = (data.speakerId || "").toString().trim();
        const pendingCompanionId = (data.pendingCompanionId || "").toString().trim();
        const lastSessionId = (data.lastSessionId || "").toString().trim();

        if (!offerSpeakerId) {
          throw new HttpsError("failed-precondition", "Oferta invalida (sin usuario).");
        }
        if (status !== "active") {
          throw new HttpsError("failed-precondition", "La oferta ya no esta disponible.");
        }
        if (pendingCompanionId || lastSessionId) {
          throw new HttpsError("failed-precondition", "La oferta ya fue tomada.");
        }

        const updateData = {
          status: "pending_speaker",
          pendingSpeakerId: offerSpeakerId,
          pendingCompanionId: uid,
          pendingCompanionAlias: currentUserAlias,
          pendingSince: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        };
        if (currentUserPhotoUrl) {
          updateData.pendingCompanionPhotoUrl = currentUserPhotoUrl;
        }

        tx.update(offerRef, updateData);
      });

      return { ok: true };
    }
  );

  // ============================================================
  // CENTRALIZED PAYMENT LOGIC (HELPER)
  // ============================================================
  function makeUserPaymentDocId(sessionId, direction) {
    return `session_${sessionId}_${direction}`;
  }

  async function upsertUserPayment({
    uid,
    paymentId,
    amountCents,
    currency,
    direction,
    status,
    sessionId,
    offerId,
    paymentIntentId,
    transferId,
    transferStatus,
    platformFeeCents,
  }) {
    if (!uid || !paymentId) return;

    const ref = db.collection("users").doc(uid).collection("payments").doc(paymentId);
    const existing = await ref.get();
    const payload = {
      amountCents: Math.max(0, Math.trunc(asNumber(amountCents))),
      currency: normalizeCurrency(currency || "mxn").toUpperCase(),
      type: "sesion",
      direction,
      status,
      updatedAt: FieldValue.serverTimestamp(),
    };

    if (sessionId) payload.sessionId = sessionId;
    if (offerId) payload.offerId = offerId;
    if (paymentIntentId) payload.paymentIntentId = paymentIntentId;
    if (transferId) payload.transferId = transferId;
    if (transferStatus) payload.transferStatus = transferStatus;
    if (platformFeeCents !== undefined) {
      payload.platformFeeCents = Math.max(0, Math.trunc(asNumber(platformFeeCents)));
    }
    if (!existing.exists) {
      payload.createdAt = FieldValue.serverTimestamp();
    }

    await ref.set(payload, { merge: true });
  }

  async function recordSpeakerCharge({
    sessionId,
    session,
    amountCents,
    paymentIntentId,
    status,
  }) {
    const speakerId = (session.speakerId || "").toString().trim();
    if (!speakerId) return;

    await upsertUserPayment({
      uid: speakerId,
      paymentId: makeUserPaymentDocId(sessionId, "charge"),
      amountCents,
      currency: session.holdCurrency || session.currency || "mxn",
      direction: "charge",
      status,
      sessionId,
      offerId: (session.offerId || "").toString().trim(),
      paymentIntentId,
    });
  }

  async function recordCompanionPayout({
    sessionId,
    session,
    amountCents,
    status,
    transferId,
    transferStatus,
    platformFeeCents,
  }) {
    const companionId = (session.companionId || "").toString().trim();
    if (!companionId) return;

    await upsertUserPayment({
      uid: companionId,
      paymentId: makeUserPaymentDocId(sessionId, "payout"),
      amountCents,
      currency: session.holdCurrency || session.currency || "mxn",
      direction: "payout",
      status,
      sessionId,
      offerId: (session.offerId || "").toString().trim(),
      paymentIntentId: (session.paymentIntentId || "").toString().trim(),
      transferId,
      transferStatus,
      platformFeeCents,
    });
  }

  async function processSessionCompletion(sessionId, session = {}) {
    const sessionStatus = (session.status || "").toString().trim();
    if (sessionStatus !== "completed") {
      return {
        ok: false,
        skipped: true,
        reason: "session_not_completed",
        captured: false,
        released: false,
      };
    }

    const paymentIntentId = (session.paymentIntentId || "").toString().trim();
    const paymentCaptured = session.paymentCaptured === true;
    const paymentStatus = (session.paymentIntentStatus || "").toString().trim();
    const totalCostCents = Math.trunc(asNumber(session.totalCostCents || 0));

    if (!paymentIntentId) {
      return {
        ok: true,
        skipped: true,
        reason: "no_payment_intent",
        captured: false,
        released: false,
      };
    }
    if (paymentCaptured) {
      return {
        ok: true,
        skipped: true,
        reason: "already_captured",
        captured: true,
        released: false,
        capturedAmountCents: totalCostCents,
      };
    }
    if (paymentStatus === "succeeded") {
      return {
        ok: true,
        skipped: true,
        reason: "already_succeeded",
        captured: true,
        released: false,
        capturedAmountCents: totalCostCents,
      };
    }
    if (paymentStatus === "cancelled") {
      return {
        ok: true,
        skipped: true,
        reason: "already_cancelled",
        captured: false,
        released: true,
        capturedAmountCents: 0,
      };
    }

    console.log(`[Billing] Procesando sesion ${sessionId}...`);

    let realSeconds = computeRealSeconds(session);
    
    // Regla: Primer minuto (60s o menos) es cortesía. Se fuerza a 0 para cancelar hold sin comisiones.
    if (realSeconds <= 60) {
      console.log(`[Billing] Duracion ${realSeconds}s <= 60s. Regla de cortesía, forzando a 0s.`);
      realSeconds = 0;
    }

    if (realSeconds <= 0) {
      console.log("[Billing] Duracion 0s. Liberando hold.");
      return await executeReleaseHold(sessionId, paymentIntentId, session);
    }

    const billingMinutes = Math.ceil(realSeconds / 60);
    const captureCurrency = normalizeCurrency(session.holdCurrency || session.currency || "mxn");
    let calculatedAmount = billingMinutes * PRICE_PER_MINUTE_CENTS;
    calculatedAmount = applyStripeMinimumAmount(calculatedAmount, captureCurrency);

    const authorizedAmount = asNumber(session.holdAmountCents || 0);
    if (authorizedAmount > 0 && calculatedAmount > authorizedAmount) {
      console.log(`[Billing] Tope alcanzado: ${calculatedAmount} > ${authorizedAmount}. Ajustando a ${authorizedAmount}.`);
      calculatedAmount = authorizedAmount;
    }

    console.log(`[Billing] ${realSeconds}s -> ${billingMinutes} min = $${calculatedAmount/100}. Hold: $${authorizedAmount/100}`);

    if (calculatedAmount <= 0) {
      return await executeReleaseHold(sessionId, paymentIntentId, session);
    }

    return await executeCapture(sessionId, paymentIntentId, calculatedAmount, session, billingMinutes);
  }

  async function executeReleaseHold(sessionId, piId, session) {
    const stripe = require("stripe")(STRIPE_SECRET_KEY.value());
    const sessionRef = db.collection("sessions").doc(sessionId);
    try {
      await stripe.paymentIntents.cancel(piId);
    } catch (e) {
      console.warn(`[Billing] Cancel warning: ${e.message}`);
    }
    
    await sessionRef.update({
        paymentCaptured: false,
        paymentIntentStatus: "cancelled",
        totalCostCents: 0,
        billingMinutes: 0,
        paymentProcessedAt: FieldValue.serverTimestamp(),
    });

    try {
      await recordSpeakerCharge({
        sessionId,
        session,
        amountCents: 0,
        paymentIntentId: piId,
        status: "cancelado",
      });
    } catch (e) {
      console.error(`[Billing] Speaker history (release) failed: ${e.message}`);
    }

    // Liberar oferta
    const offerId = session.offerId;
    if (offerId) {
       await db.collection("offers").doc(offerId).update({
          status: "active",
          lastSessionId: FieldValue.delete(),
          usedAt: FieldValue.delete(),
          holdPaymentIntentId: FieldValue.delete(),
       });
    }
    return {
      ok: true,
      released: true,
      captured: false,
      result: "released",
      capturedAmountCents: 0,
    };
  }

  async function executeCapture(sessionId, piId, amountToCapture, session, billingMinutes) {
    const stripe = require("stripe")(STRIPE_SECRET_KEY.value());
    const sessionRef = db.collection("sessions").doc(sessionId);

    try {
      const pi = await stripe.paymentIntents.capture(
        piId,
        { amount_to_capture: amountToCapture },
        { idempotencyKey: `capture_${sessionId}` }
      );

      // Actualizar sesión con resultado FINANCIERO
      await sessionRef.update({
         paymentCaptured: true,
         paymentIntentStatus: pi.status,
         totalCostCents: amountToCapture,
         billingMinutes: billingMinutes,
         paymentProcessedAt: FieldValue.serverTimestamp(),
      });

      // TRANSFER LOGIC (Companions)
      // Ejecutamos la transferencia asíncronamente
      try {
        await recordSpeakerCharge({
          sessionId,
          session,
          amountCents: amountToCapture,
          paymentIntentId: pi.id,
          status: "pagado",
        });
      } catch (e) {
        console.error(`[Billing] Speaker history (capture) failed: ${e.message}`);
      }

      await processCompanionTransfer(sessionId, session, pi, amountToCapture);

      return {
        ok: true,
        captured: true,
        released: false,
        result: "captured",
        capturedAmountCents: amountToCapture,
        paymentIntentId: pi.id,
        billingMinutes,
      };

    } catch (err) {
      console.error(`[Billing] Capture Error: ${err.message}`);

      // Si Stripe indica que el PI ya fue capturado, recuperamos el estado real
      // en lugar de marcar error (evita que un doble trigger borre el cobro exitoso)
      const errCode = (err?.code || err?.raw?.code || "").toString().toLowerCase();
      const errMsg = (err?.raw?.message || err?.message || "").toString().toLowerCase();
      const isAlreadyCaptured =
        errCode === "charge_already_captured" ||
        errMsg.includes("already been captured") ||
        errMsg.includes("already captured");

      if (isAlreadyCaptured) {
        console.log(`[Billing] PI ${piId} ya fue capturado anteriormente. Recuperando estado desde Stripe.`);
        try {
          const freshPi = await stripe.paymentIntents.retrieve(piId);
          const capturedAmount = asNumber(freshPi.amount_received) || amountToCapture;
          await sessionRef.update({
            paymentCaptured: true,
            paymentIntentStatus: freshPi.status,
            totalCostCents: capturedAmount,
            billingMinutes: billingMinutes,
            paymentProcessedAt: FieldValue.serverTimestamp(),
          });
          return {
            ok: true,
            captured: true,
            released: false,
            result: "captured_recovered",
            capturedAmountCents: capturedAmount,
            paymentIntentId: piId,
            billingMinutes,
          };
        } catch (recoverErr) {
          console.error(`[Billing] Recovery failed: ${recoverErr.message}`);
        }
      }

      // Error real (ej. hold expirado): marcamos en DB
      await sessionRef.update({
        paymentError: err.message,
        paymentProcessedAt: FieldValue.serverTimestamp(),
      });
      throw err;
    }
  }

  async function processCompanionTransfer(sessionId, session, paymentIntent, grossAmount) {
    const companionId = (session.companionId || "").toString().trim();
    if (!companionId) return;

    if (session.transferId) return;

    const sessionRef = db.collection("sessions").doc(sessionId);
    const gross = Math.trunc(asNumber(grossAmount));
    
    // Nueva logica: Escucha absorbe comisiones de Stripe y Plataforma asegura 20%
    // Stripe fee estimado = (3.6% de gross + $3.00 MXN) * 1.16 IVA
    const stripeVariableFee = gross * 0.036;
    const stripeFixedFee = 300; // 300 centavos = $3.00 MXN
    const stripeTotalFee = (stripeVariableFee + stripeFixedFee) * 1.16;
    
    // Formula red de la Escucha: 80% del cobro MENOS todas las comisiones de Stripe
    const rawNet = (gross * 0.80) - stripeTotalFee;
    const net = rawNet > 0 ? Math.trunc(rawNet) : 0;
    
    // Lo que sobra es exactamente la tajada limpia de la plataforma + el cobro que le tocara descontar a Stripe
    const fee = gross - net;

    if (net <= 0) {
      await sessionRef.update({
        transferStatus: "skipped_zero_net",
        platformFeeCents: fee,
      });
      return;
    }

    try {
      const userSnap = await db.collection("users").doc(companionId).get();
      const companion = userSnap.data() || {};
      const connectId = (companion.stripeConnectAccountId || "").toString().trim();

      if (!connectId) {
        await sessionRef.update({
          transferStatus: "no_connect_account",
          platformFeeCents: fee,
        });
        await recordCompanionPayout({
          sessionId,
          session,
          amountCents: net,
          status: "sin_cuenta",
          transferStatus: "no_connect_account",
          platformFeeCents: fee,
        });
        return;
      }

      await recordCompanionPayout({
        sessionId,
        session,
        amountCents: net,
        status: "pendiente",
        transferStatus: "pending",
        platformFeeCents: fee,
      });

      const stripe = require("stripe")(STRIPE_SECRET_KEY.value());
      const latestCharge = paymentIntent.latest_charge;
      const chargeId = typeof latestCharge === "string" ? latestCharge : latestCharge?.id;
      if (!chargeId) {
        throw new Error("PaymentIntent sin latest_charge para transfer.");
      }

      const transfer = await stripe.transfers.create(
        {
          amount: net,
          currency: normalizeCurrency(session.holdCurrency || session.currency || "mxn"),
          destination: connectId,
          source_transaction: chargeId,
          metadata: { sessionId, type: "companion_payout" },
        },
        { idempotencyKey: `transfer_${sessionId}` }
      );

      await sessionRef.update({
        transferId: transfer.id,
        transferAmountCents: net,
        transferStatus: "succeeded",
        platformFeeCents: fee,
      });

      await recordCompanionPayout({
        sessionId,
        session,
        amountCents: net,
        status: "pagado",
        transferId: transfer.id,
        transferStatus: "succeeded",
        platformFeeCents: fee,
      });
    } catch (e) {
      console.error(`[Billing] Transfer failed: ${e.message}`);
      await sessionRef.update({
        transferStatus: "failed",
        transferError: e.message,
        platformFeeCents: fee,
      });
      try {
        await recordCompanionPayout({
          sessionId,
          session,
          amountCents: net > 0 ? net : 0,
          status: "fallido",
          transferStatus: "failed",
          platformFeeCents: fee,
        });
      } catch (historyErr) {
        console.error(`[Billing] Companion history (transfer failed) failed: ${historyErr.message}`);
      }
    }
  }

  // ============================================================
  // TRIGGER: AUTOMATIC CAPTURE
  // ============================================================
  exports.triggerSessionCompletion = onDocumentUpdated(
    { document: "sessions/{sessionId}", region: "us-central1", secrets: [STRIPE_SECRET_KEY] },
    async (event) => {
      const before = event.data.before.data();
      const after = event.data.after.data();
      
      // Solo nos interesa cuando pasa a 'completed'
      if (before.status === "completed" || after.status !== "completed") return;

      console.log(`[Trigger] Session ${event.params.sessionId} completed. Checking payment...`);
      
      // Pequeño delay para asegurar que escrituras concurrentes terminen (opcional pero seguro)
      // await new Promise(r => setTimeout(r, 1000));

      await processSessionCompletion(event.params.sessionId, after);
    }
  );

  // ============================================================
  // OLD ONCALL (WRAPPER) - Mantener para compatibilidad cliente
  // ============================================================
  exports.payments_captureSessionPayment = onCall(
    { region: "us-central1", secrets: [STRIPE_SECRET_KEY] },
    async (request) => {
      if (!request.auth) throw new HttpsError("unauthenticated", "Auth requerida.");
      const uid = request.auth.uid;
      const sessionId = (request.data?.sessionId || "").toString().trim();
      if (!sessionId) throw new HttpsError("invalid-argument", "No sessionId");

      const sessionSnap = await db.collection("sessions").doc(sessionId).get();
      if (!sessionSnap.exists) throw new HttpsError("not-found", "Session not found");

      const session = sessionSnap.data() || {};
      const speakerId = (session.speakerId || "").toString().trim();
      const companionId = (session.companionId || "").toString().trim();
      if (uid !== speakerId && uid !== companionId) {
        throw new HttpsError("permission-denied", "No puedes procesar el cobro de esta sesion.");
      }

      const status = (session.status || "").toString().trim();
      if (status !== "completed") {
        throw new HttpsError("failed-precondition", "La sesion aun no esta finalizada.");
      }

      const result = await processSessionCompletion(sessionId, session);
      return result;
    }
  );

  /* 
     LEGACY FUNCTION REPLACED BY WRAPPER ABOVE
     (Old logic lines 805-1100 approximately)
     We are completely replacing the specific export `payments_captureSessionPayment`
     with the code block above.
  */

  // ============================================================
  // PAYMENTS (STRIPE REAL): CAPTURE al finalizar sesion
  // ============================================================
  /* MOVED TO WRAPPER ABOVE */


  // ============================================================
  // STRIPE CONNECT (EXPRESS) - Companions (MXN / MX)
  // ============================================================

  exports.connect_createExpressAccount = onCall(
    { region: "us-central1", secrets: [STRIPE_SECRET_KEY] },
    async (request) => {
      if (!request.auth) throw new HttpsError("unauthenticated", "Auth requerida.");

      const uid = request.auth.uid;
      const userRef = db.collection("users").doc(uid);
      const userSnap = await userRef.get();
      const user = userSnap.data() || {};

      // Si ya existe, regresamos
      const existing = (user.stripeConnectAccountId || "").toString().trim();
      if (existing) return { ok: true, already: true, accountId: existing };

      const stripe = require("stripe")(STRIPE_SECRET_KEY.value());

      // Email (si existe en token)
      const email = (request.auth.token?.email || "").toString().trim() || undefined;

      try {
        const account = await stripe.accounts.create({
          type: "express",
          country: "MX",
          email,
          capabilities: {
            transfers: { requested: true }, // ✅ para recibir transfers
          },
          metadata: { firebaseUid: uid, app: "lissen" },
        });

        await userRef.set(
          {
            stripeConnectAccountId: account.id,
            stripeConnectCreatedAt: FieldValue.serverTimestamp(),
            stripeConnectUpdatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );

        return { ok: true, accountId: account.id };
      } catch (err) {
        const msg =
          err && err.raw && err.raw.message ? err.raw.message : err?.message || String(err);
        throw new HttpsError("failed-precondition", `No se pudo crear cuenta Connect: ${msg}`);
      }
    }
  );

  exports.connect_createOnboardingLink = onCall(
    { region: "us-central1", secrets: [STRIPE_SECRET_KEY] },
    async (request) => {
      if (!request.auth) throw new HttpsError("unauthenticated", "Auth requerida.");

      const uid = request.auth.uid;
      const userRef = db.collection("users").doc(uid);
      const userSnap = await userRef.get();
      const user = userSnap.data() || {};

      let accountId = (user.stripeConnectAccountId || "").toString().trim();

      // Si no existe, la creamos aquí mismo para simplificarte el flujo
      if (!accountId) {
        const stripe = require("stripe")(STRIPE_SECRET_KEY.value());
        const email = (request.auth.token?.email || "").toString().trim() || undefined;

        const account = await stripe.accounts.create({
          type: "express",
          country: "MX",
          email,
          capabilities: { transfers: { requested: true } },
          metadata: { firebaseUid: uid, app: "lissen" },
        });

        accountId = account.id;

        await userRef.set(
          {
            stripeConnectAccountId: accountId,
            stripeConnectCreatedAt: FieldValue.serverTimestamp(),
            stripeConnectUpdatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }

      // WARNING: Stripe exige HTTPS.
      // Por ahora usa Firebase Hosting (aunque sea una página vacía). Luego lo refinamos.
      const returnUrl =
        (request.data?.returnUrl || "").toString().trim() || "https://lissen-mvp.web.app/stripe-return";
      const refreshUrl =
        (request.data?.refreshUrl || "").toString().trim() || "https://lissen-mvp.web.app/stripe-refresh";

      const stripe = require("stripe")(STRIPE_SECRET_KEY.value());

      try {
        const link = await stripe.accountLinks.create({
          account: accountId,
          refresh_url: refreshUrl,
          return_url: returnUrl,
          type: "account_onboarding",
        });

        // Guardamos que inició onboarding (opcional)
        await userRef.set(
          {
            stripeConnectOnboardingStartedAt: FieldValue.serverTimestamp(),
            stripeConnectUpdatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );

        return { ok: true, accountId, url: link.url };
      } catch (err) {
        const msg =
          err && err.raw && err.raw.message ? err.raw.message : err?.message || String(err);
        throw new HttpsError("failed-precondition", `No se pudo crear onboarding link: ${msg}`);
      }
    }
  );

  exports.connect_getAccountStatus = onCall(
    { region: "us-central1", secrets: [STRIPE_SECRET_KEY] },
    async (request) => {
      if (!request.auth) throw new HttpsError("unauthenticated", "Auth requerida.");

      const uid = request.auth.uid;
      const userRef = db.collection("users").doc(uid);
      const userSnap = await userRef.get();
      const user = userSnap.data() || {};

      const accountId = (user.stripeConnectAccountId || "").toString().trim();
      if (!accountId) {
        throw new HttpsError("failed-precondition", "No hay stripeConnectAccountId en el usuario.");
      }

      const stripe = require("stripe")(STRIPE_SECRET_KEY.value());

      try {
        const acct = await stripe.accounts.retrieve(accountId);

        const detailsSubmitted = !!acct.details_submitted;
        const payoutsEnabled = !!acct.payouts_enabled;
        const chargesEnabled = !!acct.charges_enabled; // no lo necesitamos ahorita, pero sirve para status

        await userRef.set(
          {
            stripeConnectDetailsSubmitted: detailsSubmitted,
            stripeConnectPayoutsEnabled: payoutsEnabled,
            stripeConnectChargesEnabled: chargesEnabled,
            stripeConnectUpdatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );

        return {
          ok: true,
          accountId,
          detailsSubmitted,
          payoutsEnabled,
          chargesEnabled,
        };
      } catch (err) {
        const msg =
          err && err.raw && err.raw.message ? err.raw.message : err?.message || String(err);
        throw new HttpsError("failed-precondition", `No se pudo leer cuenta Connect: ${msg}`);
      }
    }
  );

  exports.connect_createLoginLink = onCall(
    { region: "us-central1", secrets: [STRIPE_SECRET_KEY] },
    async (request) => {
      if (!request.auth) throw new HttpsError("unauthenticated", "Auth requerida.");

      const uid = request.auth.uid;
      const userRef = db.collection("users").doc(uid);
      const userSnap = await userRef.get();
      const user = userSnap.data() || {};

      const accountId = (user.stripeConnectAccountId || user.stripeAccountId || "").toString().trim();
      if (!accountId) {
        throw new HttpsError("failed-precondition", "No tienes cuenta Connect vinculada.");
      }

      const stripe = require("stripe")(STRIPE_SECRET_KEY.value());

      try {
        // Obtenemos los detalles de la cuenta para ver si ya completó el onboarding
        const account = await stripe.accounts.retrieve(accountId);

        if (account.details_submitted) {
          // Ya terminó el onboarding, le damos el Login Link (Panel Express normal)
          const link = await stripe.accounts.createLoginLink(accountId);
          return { ok: true, url: link.url };
        } else {
          // NO ha terminado el onboarding, generamos un Account Link para que lo termine
          const link = await stripe.accountLinks.create({
            account: accountId,
            refresh_url: "https://lissen.app/reauth", // Cambia esto por tu dominio real si tienes
            return_url: "https://lissen.app/return",  // Cambia esto por tu dominio real si tienes
            type: "account_onboarding",
          });
          return { ok: true, url: link.url };
        }
      } catch (error) {
        console.error("Error al crear link de Stripe:", error);
        throw new HttpsError("invalid-argument", "Error de Stripe: " + error.message);
      }
    }
  );


