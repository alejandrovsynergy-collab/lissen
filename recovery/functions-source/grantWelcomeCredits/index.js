import admin from 'firebase-admin';
import { onCall, onRequest, HttpsError } from 'firebase-functions/v2/https';
import { defineSecret } from 'firebase-functions/params';
import Stripe from 'stripe';
import { FREE_WELCOME_CREDITS, getCreditPackage } from './credits.js';

admin.initializeApp();

const db = admin.firestore();
const stripeSecretKey = defineSecret('STRIPE_SECRET_KEY');
const stripeWebhookSecret = defineSecret('STRIPE_WEBHOOK_SECRET');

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
