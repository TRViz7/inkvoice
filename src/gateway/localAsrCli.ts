import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LOCAL_ASR_MODEL_ID, LocalAsrManager } from "./localAsr.js";
import { resolveLocalSpeechConfig, speechSettingsFromConfig } from "./speech.js";
import { createStore } from "./store.js";

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function runLocalAsrCli(argv: string[]): Promise<number> {
  const action = (argv[0] && !argv[0].startsWith("-") ? argv[0] : "status").toLowerCase();
  const asJson = argv.includes("--json");
  const enableEdgeTts = argv.includes("--with-tts") || argv.includes("--enable-tts");
  const skipEnable = argv.includes("--no-enable");

  const manager = new LocalAsrManager();

  if (action === "status") {
    const st = manager.status();
    if (asJson) {
      console.log(JSON.stringify(st, null, 2));
      return 0;
    }
    console.log(`\nInkVoice Built-in Local ASR (${st.modelName})`);
    console.log(`  Status   : ${st.ready ? "ready" : st.state}`);
    console.log(`  Runtime  : ${st.runtimeInstalled ? "installed (sherpa-onnx-node)" : "not installed"}`);
    console.log(`  Model    : ${st.modelInstalled ? "installed" : "not downloaded"} (${st.modelDir})`);
    if (!st.ready) {
      console.log(`\nRun "node ./bin/inkvoice.mjs asr install" to download (~270 MB total, no Python/GPU needed).\n`);
    } else {
      console.log("");
    }
    return 0;
  }

  if (action === "remove" || action === "uninstall") {
    const st = manager.uninstall();
    try {
      const store = createStore();
      const defaults = speechSettingsFromConfig(resolveLocalSpeechConfig());
      const current = store.getSpeechSettings(defaults);
      if (current.transcription.provider === "local") {
        store.updateSpeechSettings({
          ...current,
          transcription: { ...current.transcription, provider: "off" }
        });
      }
      store.close();
    } catch {
      // Ignore if store cannot be opened.
    }
    if (asJson) {
      console.log(JSON.stringify(st, null, 2));
      return 0;
    }
    console.log("Removed built-in local ASR runtime and model files.");
    return 0;
  }

  if (action !== "install" && action !== "download") {
    console.error(`Unknown asr command "${action}". Use "status", "install", or "remove".`);
    return 1;
  }

  if (!asJson) {
    console.log(`\nInstalling InkVoice Built-in Local ASR (SenseVoiceSmall INT8 · ~270 MB, CPU-only)...`);
  }

  let lastLogAt = 0;
  let lastStep = "";
  const finalStatus = await manager.startInstall({
    onProgress: (st) => {
      if (asJson) return;
      const now = Date.now();
      const stepKey = `${st.state}:${st.currentStep ?? ""}`;
      if (stepKey !== lastStep || now - lastLogAt >= 600 || st.state === "ready") {
        lastStep = stepKey;
        lastLogAt = now;
        if (st.state === "installing_runtime") {
          console.log("  • Installing sherpa-onnx-node prebuilt runtime (~36 MB)...");
        } else if (st.state === "downloading_model") {
          console.log(
            `  • Downloading model: ${formatMb(st.downloadedBytes)} / ${formatMb(st.totalBytes)} (${st.percent}%)${st.source ? ` via ${st.source}` : ""}`
          );
        } else if (st.state === "verifying") {
          console.log(`  • ${st.currentStep ?? "Verifying SHA-256..."}`);
        }
      }
    }
  });

  if (!finalStatus.ready) {
    if (asJson) {
      console.log(JSON.stringify(finalStatus, null, 2));
    } else {
      console.error(`\nFailed to install built-in local ASR: ${finalStatus.error ?? "unknown error"}`);
    }
    return 1;
  }

  if (!skipEnable) {
    try {
      const store = createStore();
      const defaults = speechSettingsFromConfig(resolveLocalSpeechConfig());
      const current = store.getSpeechSettings(defaults);
      store.updateSpeechSettings({
        ...current,
        ...(enableEdgeTts ? { autoSpeak: true } : {}),
        transcription: {
          ...current.transcription,
          provider: "local",
          model: LOCAL_ASR_MODEL_ID
        },
        ...(enableEdgeTts && current.synthesis.provider === "off"
          ? { synthesis: { ...current.synthesis, provider: "edgetts" } }
          : {})
      });
      store.close();
    } catch {
      // Non-fatal: user can still enable in /settings or via INKVOICE_ASR_PROVIDER=local.
    }
  }

  if (asJson) {
    console.log(JSON.stringify(finalStatus, null, 2));
    return 0;
  }

  console.log(`\n✓ Built-in local ASR ready at ${finalStatus.modelDir}`);
  if (!skipEnable) {
    console.log(
      `  Enabled local SenseVoiceSmall INT8${enableEdgeTts ? " + Edge TTS" : ""} in InkVoice settings.`
    );
  }
  console.log(`  Restart InkVoice if it is already running, or open /settings?section=speech.\n`);
  return 0;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain || process.env.INKVOICE_RUN_ASR_CLI === "1") {
  const idx = process.argv.indexOf("asr");
  const cliArgs = idx >= 0 ? process.argv.slice(idx + 1) : process.argv.slice(2);
  process.exitCode = await runLocalAsrCli(cliArgs);
}
