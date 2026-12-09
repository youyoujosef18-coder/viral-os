/// <reference lib="webworker" />
// Runs the on-device model off the main thread so the page stays responsive while it loads and writes.
import { WebWorkerMLCEngineHandler } from "@mlc-ai/web-llm";

const handler = new WebWorkerMLCEngineHandler();
self.onmessage = (msg: MessageEvent) => handler.onmessage(msg);
