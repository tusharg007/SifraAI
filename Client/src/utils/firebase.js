import { initializeApp } from "firebase/app";
import {getAuth, GoogleAuthProvider} from "firebase/auth"
const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: "sifra-a1d8e.firebaseapp.com",
  projectId: "sifra-a1d8e",
  storageBucket: "sifra-a1d8e.firebasestorage.app",
  messagingSenderId: "994348191209",
  appId: "1:994348191209:web:77d7645e5049c314818f78"
};

// Initialize Firebase
const app = initializeApp(firebaseConfig);

const auth = getAuth(app)
const provider = new GoogleAuthProvider()

export {auth , provider}

