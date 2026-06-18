import admin from 'firebase-admin';
import { onDocumentUpdated } from 'firebase-functions/v2/firestore';
import { onCall, onRequest, HttpsError } from 'firebase-functions/v2/https';
import { defineSecret } from 'firebase-functions/params';
import { AccessToken } from 'livekit-server-sdk';
import Stripe from 'stripe';
import {
  BILLING_MINIMUM_MINUTES,
  CREDIT_PRICE_PER_MINUTE,
  FREE_WELCOME_CREDITS,
  getCreditPackage,
} from './credits.js';

admin.initializeApp();

const db = admin.firestore();
const stripeSecretKey = defineSecret('STRIPE_SECRET_KEY');
const stripeWebhookSecret = defineSecret('STRIPE_WEBHOOK_SECRET');
const livekitUrl = defineSecret('LIVEKIT_URL');
const livekitApiKey = defineSecret('LIVEKIT_API_KEY');
const livekitApiSecret = defineSecret('LIVEKIT_API_SECRET');

function stripeClient() {
  return new Stripe(stripeSecretKey.value());
}

function getRequestOrigin(request) {
  const origin = request.rawRequest?.headers?.origin || request.data?.origin;
  if (typeof origin !== 'string') return null;
  if (origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:')) return origin;
  if (/^https:\/\/[a-z0-9.-]+$/i.test(origin)) return origin;
  return null;
}

function timestampToMillis(value) {
  if (!value) return 0;
  if (typeof value.toMillis === 'function') return value.toMillis();
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  return 0;
}

function hasExistingSessionCharge(session) {
  return Number(session.chargedCredits || 0) > 0
    || session.billingStatus === 'charged'
    || session.creditChargeStatus === 'charged';
}

function calculateSessionBilling(session) {
  const startedAt = timestampToMillis(session.startedAt)
    || timestampToMillis(session.createdAt)
    || Date.now();
  const endedAt = timestampToMillis(session.endedAt) || Date.now();
  const realDurationSeconds = Math.max(1, Math.round((endedAt - startedAt) / 1000));
  const realDurationMinutes = Math.max(1, Math.ceil(realDurationSeconds / 60));
  const billingMinutes = Math.max(BILLING_MINIMUM_MINUTES, realDurationMinutes);
  const chargedCredits = billingMinutes * CREDIT_PRICE_PER_MINUTE;

  return {
    realDurationSeconds,
    realDurationMinutes,
    billingMinutes,
    chargedCredits,
    totalCostCents: chargedCredits * 100,
  };
}

function offerIsExpired(offer) {
  const expiresMs = timestampToMillis(offer.expiresAt);
  return Boolean(expiresMs && expiresMs <= Date.now());
}

function sessionParticipants(session) {
  return Array.from(new Set([
    ...(Array.isArray(session.participants) ? session.participants : []),
    session.speakerId,
    session.speakerUserId,
    session.listenerId,
    session.listenerUserId,
  ].filter(Boolean)));
}

function assertCanUseLiveKitSession(session, userId) {
  const participants = sessionParticipants(session);
  if (!participants.includes(userId)) {
    throw new HttpsError('permission-denied', 'No puedes usar la llamada de esta sesion.');
  }
  if (session.status !== 'active') {
    throw new HttpsError('failed-precondition', 'La llamada solo esta disponible en sesiones activas.');
  }
}

function liveKitRoomName(sessionId) {
  return `lissen-session-${sessionId}`;
}

async function chargeSessionCreditsTransaction({
  sessionId,
  endedBy,
  endedReason = 'user',
  requireActive = false,
}) {
  const sessionRef = db.collection('sessions').doc(sessionId);
  const transactionRef = db.collection('creditTransactions').doc();
  let result = null;

  await db.runTransaction(async (transaction) => {
    const sessionSnap = await transaction.get(sessionRef);
    if (!sessionSnap.exists) {
      throw new HttpsError('not-found', 'Sesion no encontrada.');
    }

    const session = sessionSnap.data();
    if (hasExistingSessionCharge(session)) {
      result = {
        alreadyCharged: true,
        realDurationSeconds: Number(session.realDurationSeconds || 0),
        realDurationMinutes: Number(session.realDurationMinutes || 0),
        billingMinutes: Number(session.billingMinutes || 0),
        chargedCredits: Number(session.chargedCredits || 0),
        balanceAfter: null,
        payerId: session.speakerId || session.speakerUserId || null,
      };
      return;
    }

    if (requireActive && session.status !== 'active') {
      throw new HttpsError('failed-precondition', 'Esta sesion ya no esta activa.');
    }

    if (!requireActive && session.status !== 'completed') {
      result = { skipped: true, reason: 'session_not_completed' };
      return;
    }

    const speakerId = session.speakerId || session.speakerUserId;
    if (!speakerId) {
      throw new HttpsError('failed-precondition', 'La sesion no tiene usuario pagador.');
    }

    const payerRef = db.collection('users').doc(speakerId);
    const payerSnap = await transaction.get(payerRef);
    const currentBalance = Number(payerSnap.data()?.creditBalance || 0);
    const billing = calculateSessionBilling(session);

    if (currentBalance < billing.chargedCredits) {
      transaction.set(sessionRef, {
        billingStatus: 'failed_insufficient_credits',
        billingError: `Saldo insuficiente: ${currentBalance}/${billing.chargedCredits}`,
        billingAttemptedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
      throw new HttpsError(
        'failed-precondition',
        `Saldo insuficiente para cerrar la sesion. Tienes ${currentBalance} creditos y se requieren ${billing.chargedCredits}.`
      );
    }

    const balanceAfter = currentBalance - billing.chargedCredits;
    const now = admin.firestore.FieldValue.serverTimestamp();
    const sessionPatch = {
      status: 'completed',
      endedAt: session.endedAt || now,
      endedBy: endedBy || session.endedBy || 'system',
      endedReason: endedReason || session.endedReason || 'user',
      realDurationSeconds: billing.realDurationSeconds,
      realDurationMinutes: billing.realDurationMinutes,
      billingMinutes: billing.billingMinutes,
      billingMinLimit: BILLING_MINIMUM_MINUTES,
      pricePerMinuteCredits: CREDIT_PRICE_PER_MINUTE,
      pricePerMinuteCents: CREDIT_PRICE_PER_MINUTE * 100,
      chargedCredits: billing.chargedCredits,
      totalCostCents: billing.totalCostCents,
      billingStatus: 'charged',
      creditChargeStatus: 'charged',
      chargedAt: now,
      updatedAt: now,
    };

    transaction.set(sessionRef, sessionPatch, { merge: true });

    if (session.offerId) {
      transaction.update(db.collection('offers').doc(session.offerId), {
        status: 'used',
        usedAt: now,
        completedAt: now,
        lastSessionId: sessionId,
        updatedAt: now,
      });
    }

    transaction.set(payerRef, {
      creditBalance: balanceAfter,
      creditCurrency: 'MXN',
      creditBalanceUpdatedAt: now,
      updatedAt: now,
    }, { merge: true });

    transaction.set(transactionRef, {
      userId: speakerId,
      type: 'session_charge',
      amountCredits: -billing.chargedCredits,
      balanceAfter,
      status: 'completed',
      relatedPurchaseId: null,
      relatedPaymentId: null,
      relatedSessionId: sessionId,
      relatedOfferId: session.offerId || null,
      provider: 'credits',
      createdAt: now,
      createdBy: endedBy || session.endedBy || 'system',
    });

    result = {
      alreadyCharged: false,
      ...billing,
      balanceAfter,
      payerId: speakerId,
    };
  });

  console.log('Session credit charge result', { sessionId, ...result });
  return result;
}

async function markPurchasePaid(session) {
  const purchaseId = session.metadata?.purchaseId;
  const userId = session.metadata?.userId;
  const packageId = session.metadata?.packageId;
  const pack = getCreditPackage(packageId);

  if (!purchaseId || !userId || !pack) {
    throw new Error('Stripe session missing required credit metadata.');
  }

  const purchaseRef = db.collection('creditPurchases').doc(purchaseId);
  const userRef = db.collection('users').doc(userId);
  const transactionRef = db.collection('creditTransactions').doc();

  await db.runTransaction(async (transaction) => {
    const purchaseSnap = await transaction.get(purchaseRef);
    if (!purchaseSnap.exists) throw new Error(`Credit purchase ${purchaseId} not found.`);

    const purchase = purchaseSnap.data();
    if (purchase.status === 'paid') return;
    if (purchase.userId !== userId || purchase.packageId !== packageId) {
      throw new Error('Credit purchase metadata mismatch.');
    }

    const userSnap = await transaction.get(userRef);
    const currentBalance = Number(userSnap.data()?.creditBalance || 0);
    const balanceAfter = currentBalance + pack.credits;
    const now = admin.firestore.FieldValue.serverTimestamp();

    transaction.update(purchaseRef, {
      status: 'paid',
      paidAt: now,
      updatedAt: now,
      stripeCheckoutSessionId: session.id,
      stripePaymentIntentId: typeof session.payment_intent === 'string'
        ? session.payment_intent
        : session.payment_intent?.id || null,
      stripeCustomerId: typeof session.customer === 'string'
        ? session.customer
        : session.customer?.id || null,
    });

    transaction.set(userRef, {
      creditBalance: balanceAfter,
      creditCurrency: 'MXN',
      creditBalanceUpdatedAt: now,
      updatedAt: now,
    }, { merge: true });

    transaction.set(transactionRef, {
      userId,
      type: 'purchase',
      amountCredits: pack.credits,
      balanceAfter,
      status: 'completed',
      relatedPurchaseId: purchaseId,
      relatedPaymentId: session.id,
      relatedSessionId: null,
      relatedOfferId: null,
      provider: 'stripe',
      createdAt: now,
      createdBy: 'system',
    });
  });
}

export const createCreditCheckoutSession = onCall({
  region: 'us-central1',
  secrets: [stripeSecretKey],
}, async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Debes iniciar sesion para comprar creditos.');
  }

  const packageId = String(request.data?.packageId || '');
  const pack = getCreditPackage(packageId);
  if (!pack) {
    throw new HttpsError('invalid-argument', 'Paquete de creditos invalido.');
  }

  const origin = getRequestOrigin(request);
  if (!origin) {
    throw new HttpsError('invalid-argument', 'Origen de checkout invalido.');
  }

  const userId = request.auth.uid;
  const email = request.auth.token.email || undefined;
  const purchaseRef = db.collection('creditPurchases').doc();
  const now = admin.firestore.FieldValue.serverTimestamp();

  await purchaseRef.set({
    userId,
    packageId: pack.id,
    amountCredits: pack.credits,
    amountCents: pack.amountCents,
    currency: 'MXN',
    provider: 'stripe',
    status: 'pending',
    createdAt: now,
    updatedAt: now,
  });

  const checkoutSession = await stripeClient().checkout.sessions.create({
    mode: 'payment',
    client_reference_id: purchaseRef.id,
    customer_email: email,
    success_url: `${origin}/?credit_purchase=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/?credit_purchase=cancelled`,
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: 'mxn',
          unit_amount: pack.amountCents,
          product_data: {
            name: `${pack.credits} creditos Lissen`,
            description: '1 credito equivale a 1 peso mexicano dentro de Lissen.',
          },
        },
      },
    ],
    metadata: {
      purchaseId: purchaseRef.id,
      userId,
      packageId: pack.id,
      credits: String(pack.credits),
    },
  });

  await purchaseRef.update({
    stripeCheckoutSessionId: checkoutSession.id,
    checkoutUrlCreatedAt: now,
    updatedAt: now,
  });

  return {
    checkoutUrl: checkoutSession.url,
    purchaseId: purchaseRef.id,
  };
});

export const grantWelcomeCredits = onCall({
  region: 'us-central1',
}, async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Debes iniciar sesion para recibir creditos de bienvenida.');
  }

  const userId = request.auth.uid;
  const userRef = db.collection('users').doc(userId);
  const transactionRef = db.collection('creditTransactions').doc();

  let balanceAfter = 0;
  let granted = false;

  await db.runTransaction(async (transaction) => {
    const userSnap = await transaction.get(userRef);
    const user = userSnap.exists ? userSnap.data() : {};
    const currentBalance = Number(user.creditBalance || 0);

    if (user.welcomeCreditsGranted === true) {
      balanceAfter = currentBalance;
      return;
    }

    balanceAfter = currentBalance + FREE_WELCOME_CREDITS;
    granted = true;
    const now = admin.firestore.FieldValue.serverTimestamp();

    transaction.set(userRef, {
      creditBalance: balanceAfter,
      creditCurrency: 'MXN',
      creditBalanceUpdatedAt: now,
      welcomeCreditsGranted: true,
      welcomeCreditsAmount: FREE_WELCOME_CREDITS,
      welcomeCreditsGrantedAt: now,
      updatedAt: now,
    }, { merge: true });

    transaction.set(transactionRef, {
      userId,
      type: 'welcome_bonus',
      amountCredits: FREE_WELCOME_CREDITS,
      balanceAfter,
      status: 'completed',
      relatedPurchaseId: null,
      relatedPaymentId: null,
      relatedSessionId: null,
      relatedOfferId: null,
      provider: 'system',
      createdAt: now,
      createdBy: 'system',
    });
  });

  return {
    granted,
    balance: balanceAfter,
  };
});

export const finishSessionAndChargeCredits = onCall({
  region: 'us-central1',
}, async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Debes iniciar sesion para finalizar la conversacion.');
  }

  const sessionId = String(request.data?.sessionId || '');
  if (!sessionId) {
    throw new HttpsError('invalid-argument', 'Falta la sesion a finalizar.');
  }

  const endedReason = String(request.data?.endedReason || 'user').slice(0, 40);
  const userId = request.auth.uid;
  const sessionSnap = await db.collection('sessions').doc(sessionId).get();
  if (!sessionSnap.exists) {
    throw new HttpsError('not-found', 'Sesion no encontrada.');
  }
  const session = sessionSnap.data();
  const participants = Array.isArray(session.participants) ? session.participants : [];
  if (!participants.includes(userId)) {
    throw new HttpsError('permission-denied', 'No puedes finalizar esta sesion.');
  }

  return chargeSessionCreditsTransaction({
    sessionId,
    endedBy: userId,
    endedReason,
    requireActive: session.status !== 'completed',
  });
});

export const extendSessionDuration = onCall({
  region: 'us-central1',
}, async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Debes iniciar sesion para extender la conversacion.');
  }

  const sessionId = String(request.data?.sessionId || '');
  const extraMinutes = Math.trunc(Number(request.data?.extraMinutes || 0));
  if (!sessionId) {
    throw new HttpsError('invalid-argument', 'Falta la sesion a extender.');
  }
  if (extraMinutes < 1) {
    throw new HttpsError('invalid-argument', 'Selecciona al menos 1 minuto extra.');
  }

  const userId = request.auth.uid;
  const sessionRef = db.collection('sessions').doc(sessionId);
  let result = null;

  await db.runTransaction(async (transaction) => {
    const sessionSnap = await transaction.get(sessionRef);
    if (!sessionSnap.exists) {
      throw new HttpsError('not-found', 'Sesion no encontrada.');
    }

    const session = sessionSnap.data();
    if (session.status !== 'active') {
      throw new HttpsError('failed-precondition', 'Esta sesion ya no esta activa.');
    }

    const payerId = session.speakerId || session.speakerUserId;
    if (payerId !== userId) {
      throw new HttpsError('permission-denied', 'Solo la persona que paga puede agregar tiempo.');
    }

    const payerRef = db.collection('users').doc(payerId);
    const payerSnap = await transaction.get(payerRef);
    const currentBalance = Number(payerSnap.data()?.creditBalance || 0);
    const currentDuration = Math.max(0, Number(session.durationMinutes || 0));
    const paidCapacityMinutes = Math.floor(currentBalance / CREDIT_PRICE_PER_MINUTE);
    const maxExtraMinutes = Math.max(0, paidCapacityMinutes - currentDuration);

    if (extraMinutes > maxExtraMinutes) {
      throw new HttpsError(
        'failed-precondition',
        `Solo puedes agregar ${maxExtraMinutes} minuto${maxExtraMinutes === 1 ? '' : 's'} con tus creditos actuales.`
      );
    }

    const nextDurationMinutes = currentDuration + extraMinutes;
    const now = admin.firestore.FieldValue.serverTimestamp();
    transaction.update(sessionRef, {
      durationMinutes: nextDurationMinutes,
      extendedMinutes: Number(session.extendedMinutes || 0) + extraMinutes,
      lastExtendedBy: userId,
      lastExtendedAt: now,
      updatedAt: now,
    });

    result = {
      extraMinutes,
      durationMinutes: nextDurationMinutes,
      extendedMinutes: Number(session.extendedMinutes || 0) + extraMinutes,
      maxExtraMinutes: Math.max(0, paidCapacityMinutes - nextDurationMinutes),
      creditBalance: currentBalance,
    };
  });

  return result;
});

export const createLiveKitToken = onCall({
  region: 'us-central1',
  secrets: [livekitUrl, livekitApiKey, livekitApiSecret],
}, async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Debes iniciar sesion para llamar.');
  }

  const sessionId = String(request.data?.sessionId || '');
  const mode = String(request.data?.mode || 'audio');
  if (!sessionId) {
    throw new HttpsError('invalid-argument', 'Falta la sesion para llamar.');
  }
  if (!['audio', 'video'].includes(mode)) {
    throw new HttpsError('invalid-argument', 'Modo de llamada invalido.');
  }

  const userId = request.auth.uid;
  const sessionRef = db.collection('sessions').doc(sessionId);
  const sessionSnap = await sessionRef.get();
  if (!sessionSnap.exists) {
    throw new HttpsError('not-found', 'Sesion no encontrada.');
  }

  const session = sessionSnap.data();
  assertCanUseLiveKitSession(session, userId);

  const roomName = liveKitRoomName(sessionId);
  const participantName = request.auth.token.name
    || request.auth.token.email
    || session.speakerAlias
    || session.listenerAlias
    || 'Usuario';

  const token = new AccessToken(livekitApiKey.value(), livekitApiSecret.value(), {
    identity: userId,
    name: participantName,
    ttl: '30m',
    metadata: JSON.stringify({ sessionId, mode }),
  });
  token.addGrant({
    room: roomName,
    roomJoin: true,
    canPublish: true,
    canSubscribe: true,
    canPublishData: true,
  });

  const existingCall = session.livekitCall || {};
  const isJoiningExistingCall = request.data?.joinExisting === true && existingCall.status === 'active';
  await sessionRef.set({
    livekitCall: {
      status: 'active',
      mode: isJoiningExistingCall ? (existingCall.mode || mode) : mode,
      roomName,
      startedBy: isJoiningExistingCall ? (existingCall.startedBy || userId) : userId,
      startedAt: isJoiningExistingCall ? (existingCall.startedAt || admin.firestore.FieldValue.serverTimestamp()) : admin.firestore.FieldValue.serverTimestamp(),
      answeredBy: isJoiningExistingCall ? userId : (existingCall.answeredBy || null),
      answeredAt: isJoiningExistingCall ? admin.firestore.FieldValue.serverTimestamp() : (existingCall.answeredAt || null),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    },
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  }, { merge: true });

  return {
    serverUrl: livekitUrl.value(),
    roomName,
    participantToken: await token.toJwt(),
    mode,
  };
});

export const endLiveKitCall = onCall({
  region: 'us-central1',
}, async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Debes iniciar sesion para colgar.');
  }

  const sessionId = String(request.data?.sessionId || '');
  if (!sessionId) {
    throw new HttpsError('invalid-argument', 'Falta la sesion para colgar.');
  }

  const userId = request.auth.uid;
  const sessionRef = db.collection('sessions').doc(sessionId);
  const sessionSnap = await sessionRef.get();
  if (!sessionSnap.exists) {
    throw new HttpsError('not-found', 'Sesion no encontrada.');
  }

  const session = sessionSnap.data();
  assertCanUseLiveKitSession(session, userId);

  await sessionRef.set({
    livekitCall: {
      ...(session.livekitCall || {}),
      status: 'ended',
      endedBy: userId,
      endedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    },
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  }, { merge: true });

  return { ended: true };
});

export const requestToTakeOffer = onCall({
  region: 'us-central1',
}, async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Debes iniciar sesion para tomar una oferta.');
  }

  const offerId = String(request.data?.offerId || '');
  if (!offerId) {
    throw new HttpsError('invalid-argument', 'Falta la oferta a tomar.');
  }

  const userId = request.auth.uid;
  const offerRef = db.collection('offers').doc(offerId);
  const userRef = db.collection('users').doc(userId);
  let result = null;

  await db.runTransaction(async (transaction) => {
    const [offerSnap, userSnap] = await Promise.all([
      transaction.get(offerRef),
      transaction.get(userRef),
    ]);

    if (!offerSnap.exists) {
      throw new HttpsError('not-found', 'Esta oferta ya no existe.');
    }

    const offer = offerSnap.data();
    const listener = userSnap.exists ? userSnap.data() : {};
    const speakerId = offer.speakerId || offer.authorUserId;
    if (!speakerId) {
      throw new HttpsError('failed-precondition', 'Esta oferta no tiene usuario creador.');
    }
    if (speakerId === userId) {
      throw new HttpsError('failed-precondition', 'No puedes tomar tu propia oferta.');
    }
    if (offer.status !== 'active' || offer.pendingListenerId || offer.lastSessionId) {
      throw new HttpsError('failed-precondition', 'Esta oferta ya fue tomada o ya no esta disponible.');
    }
    if (offerIsExpired(offer)) {
      transaction.update(offerRef, {
        status: 'expired',
        expiredAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      throw new HttpsError('failed-precondition', 'Esta oferta ya expiro.');
    }

    const pendingExpiresAt = admin.firestore.Timestamp.fromMillis(Date.now() + 2 * 60 * 1000);
    const listenerAlias = listener.alias || listener.displayName || listener.email || request.auth.token.email || 'Usuario';
    const listenerPhotoUrl = listener.photoUrl || request.auth.token.picture || null;
    const now = admin.firestore.FieldValue.serverTimestamp();

    transaction.update(offerRef, {
      status: 'pending_listener',
      pendingListenerId: userId,
      pendingListenerAlias: listenerAlias,
      pendingListenerPhotoUrl: listenerPhotoUrl,
      pendingSince: now,
      pendingExpiresAt,
      updatedAt: now,
    });

    result = {
      offerId,
      status: 'pending_listener',
      pendingListenerId: userId,
      pendingListenerAlias: listenerAlias,
      pendingListenerPhotoUrl: listenerPhotoUrl,
      pendingExpiresAt: pendingExpiresAt.toMillis(),
    };
  });

  console.log('Offer take request created', result);
  return result;
});

export const chargeCreditsWhenSessionCompletes = onDocumentUpdated({
  region: 'us-central1',
  document: 'sessions/{sessionId}',
}, async (event) => {
  const before = event.data?.before?.data() || {};
  const after = event.data?.after?.data() || {};
  const sessionId = event.params.sessionId;

  if (after.status !== 'completed') return;
  if (hasExistingSessionCharge(after)) return;
  if (before.status === 'completed' && hasExistingSessionCharge(before)) return;

  try {
    await chargeSessionCreditsTransaction({
      sessionId,
      endedBy: after.endedBy || 'system',
      endedReason: after.endedReason || 'completed_trigger',
      requireActive: false,
    });
  } catch (error) {
    console.error('Automatic session credit charge failed', {
      sessionId,
      code: error?.code,
      message: error?.message,
    });
  }
});

export const stripeWebhook = onRequest({
  region: 'us-central1',
  secrets: [stripeSecretKey, stripeWebhookSecret],
}, async (request, response) => {
  if (request.method !== 'POST') {
    response.status(405).send('Method not allowed');
    return;
  }

  let event;
  try {
    const signature = request.headers['stripe-signature'];
    event = stripeClient().webhooks.constructEvent(
      request.rawBody,
      signature,
      stripeWebhookSecret.value()
    );
  } catch (error) {
    response.status(400).send(`Webhook Error: ${error.message}`);
    return;
  }

  try {
    if (event.type === 'checkout.session.completed') {
      await markPurchasePaid(event.data.object);
    }
    response.status(200).send({ received: true });
  } catch (error) {
    console.error('Stripe webhook processing failed', error);
    response.status(500).send('Webhook processing failed');
  }
});
