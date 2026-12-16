// Test page for tests/e2e/ceo-avatar.mjs: the CEO's cinematic avatar alone, with the voice bus exposed.
import { createRoot } from "react-dom/client";
import { CeoCinematicStage } from "@/components/ceo/ceo-cinematic";
import { voiceBus } from "@/components/ceo/voice-bus";
import { playUltronSamples } from "@/components/ceo/ultron-voice";

Object.assign(window, { voiceBus, playUltronSamples });
createRoot(document.getElementById("root")!).render(
  <div style={{ background: "#000", width: "100vw", height: "100vh", display: "flex", flexDirection: "column", justifyContent: "center" }}>
    <CeoCinematicStage variant="fullscreen" className="w-full" />
  </div>,
);
