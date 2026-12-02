/* MSK Review — Firebase client config (project msk-review-52ea4, Spark free).
 * This is PUBLIC client configuration, not a secret: it only identifies
 * the Firebase project. Access is controlled by the Realtime Database
 * rules saved in the Firebase console (not in this repo):
 *   {"rules": {".read": true, ".write": "auth != null && newData.exists()"}}
 * Anyone can read the bank; only signed-in users (anonymous auth) can
 * write; deletes are forbidden (delete = move to trash, restorable).
 * Reviewer identity uses sibling nodes /reviewers, /activity and
 * /pinResetRequests (see sync.js); PINs are stored as SHA-256 hashes,
 * never plaintext. */
window.MSK_FIREBASE_CONFIG = {
  apiKey: "AIzaSyB24T7Gaj8L0PZ3cAlNMGRdiSgdLoIq-F0",
  authDomain: "msk-review-52ea4.firebaseapp.com",
  databaseURL: "https://msk-review-52ea4-default-rtdb.firebaseio.com",
  projectId: "msk-review-52ea4",
  storageBucket: "msk-review-52ea4.firebasestorage.app",
  messagingSenderId: "813984207277",
  appId: "1:813984207277:web:de087eebfb8e0c928ed124"
};
