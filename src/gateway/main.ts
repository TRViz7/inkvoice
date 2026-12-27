import { loadDotEnv } from "./env.js";
import { configureEnvHttpProxy } from "./envProxy.js";

loadDotEnv();
configureEnvHttpProxy();

await import("./server.js");
