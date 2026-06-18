import { initializeApp, getApp, getApps } from 'https://www.gstatic.com/firebasejs/10.12.5/firebase-app.js';
import { getAuth, GoogleAuthProvider, getRedirectResult, onAuthStateChanged, signInWithPopup, signInWithRedirect } from 'https://www.gstatic.com/firebasejs/10.12.5/firebase-auth.js';

const enabled = new URLSearchParams(location.search).has('auth_diag');
if (enabled) {
  const box = document.createElement('section');
  box.style.cssText = 'position:fixed;inset:8px;z-index:999999;background:#0f172a;color:#fff;font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;padding:12px;border-radius:8px;overflow:auto;white-space:pre-wrap;box-shadow:0 20px 60px #0008;';
  document.body.appendChild(box);
  const log = (...items) => {
    const line = items.map((item) => typeof item === 'string' ? item : JSON.stringify(item, null, 2)).join(' ');
    box.textContent += `${new Date().toLocaleTimeString()} ${line}\n`;
  };
  window.addEventListener('error', (event) => log('window.error', event.message));
  window.addEventListener('unhandledrejection', (event) => log('unhandledrejection', event.reason?.code || '', event.reason?.message || String(event.reason)));

  const config = {
    apiKey: 'AIzaSyCwvbAgP0ew48CpN35ar2S9YksVtbEpxwg',
    authDomain: 'lissen-mvp.firebaseapp.com',
    projectId: 'lissen-mvp',
    storageBucket: 'lissen-mvp.firebasestorage.app',
    messagingSenderId: '512203471020',
    appId: '1:512203471020:web:fd5798afe473cd2a7b0709',
  };
  const app = getApps().length ? getApp() : initializeApp(config);
  const auth = getAuth(app);
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });

  log('Auth diag loaded');
  log('href', location.href);
  log('userAgent', navigator.userAgent);
  log('cookieEnabled', String(navigator.cookieEnabled));
  try { localStorage.setItem('lissen_diag_test', '1'); log('localStorage', localStorage.getItem('lissen_diag_test')); } catch (error) { log('localStorage error', error.message); }
  try { sessionStorage.setItem('lissen_diag_test', '1'); log('sessionStorage', sessionStorage.getItem('lissen_diag_test')); } catch (error) { log('sessionStorage error', error.message); }

  onAuthStateChanged(auth, (user) => log('onAuthStateChanged', user ? { uid: user.uid, email: user.email } : 'null'));
  try {
    const result = await getRedirectResult(auth);
    log('getRedirectResult', result ? { uid: result.user.uid, email: result.user.email } : 'null');
  } catch (error) {
    log('getRedirectResult error', error.code || '', error.message || String(error));
  }

  const actions = document.createElement('div');
  actions.style.cssText = 'position:fixed;left:16px;right:16px;bottom:16px;display:grid;grid-template-columns:1fr 1fr;gap:8px;z-index:1000000;';
  actions.innerHTML = '<button id="diagPopup" style="padding:12px;border-radius:6px;border:0;font-weight:700;">Probar popup</button><button id="diagRedirect" style="padding:12px;border-radius:6px;border:0;font-weight:700;">Probar redirect</button>';
  document.body.appendChild(actions);
  document.getElementById('diagPopup').onclick = async () => {
    log('popup start');
    try { const result = await signInWithPopup(auth, provider); log('popup ok', { uid: result.user.uid, email: result.user.email }); }
    catch (error) { log('popup error', error.code || '', error.message || String(error)); }
  };
  document.getElementById('diagRedirect').onclick = async () => {
    log('redirect start');
    try { await signInWithRedirect(auth, provider); }
    catch (error) { log('redirect error', error.code || '', error.message || String(error)); }
  };
}
