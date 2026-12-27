"use client";

import { useRef, useState, useSyncExternalStore } from "react";

interface Recognition {
  lang: string;
  interimResults: boolean;
  onresult: (e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
  onend: () => void;
  onerror: () => void;
  start: () => void;
  stop: () => void;
}

type SpeechWindow = Window & {
  SpeechRecognition?: new () => Recognition;
  webkitSpeechRecognition?: new () => Recognition;
};

const recognitionClass = () => {
  const w = window as SpeechWindow;
  return w.SpeechRecognition ?? w.webkitSpeechRecognition;
};
const subscribe = () => () => {};

/** Speech in and out using the browser's own Web Speech API (Chrome, Edge, Safari). */
export function useVoice(onHeard: (text: string) => void) {
  const supported = useSyncExternalStore(subscribe, () => Boolean(recognitionClass()), () => false);
  const [listening, setListening] = useState(false);
  const [speakReplies, setSpeakReplies] = useState(false);
  const active = useRef<Recognition | null>(null);

  const toggleMic = () => {
    const Recogniser = recognitionClass();
    if (!Recogniser) return;
    if (listening) return active.current?.stop();
    window.speechSynthesis.cancel();
    const recognition = new Recogniser();
    recognition.lang = "en-IN";
    recognition.interimResults = false;
    recognition.onresult = (e) => onHeard(e.results[0][0].transcript);
    recognition.onend = recognition.onerror = () => setListening(false);
    active.current = recognition;
    setListening(true);
    recognition.start();
  };

  const speak = (text: string) => {
    if (!speakReplies || !text) return;
    const utterance = new SpeechSynthesisUtterance(text.replace(/\*\*/g, "").replace(/₹/g, "rupees "));
    utterance.lang = "en-IN";
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utterance);
  };

  const toggleSpeak = () => {
    if (speakReplies) window.speechSynthesis.cancel();
    setSpeakReplies(!speakReplies);
  };

  return { supported, listening, toggleMic, speak, speakReplies, toggleSpeak };
}
