import type { Hardware } from "../hardware";

/**
 * Setup wizard (S.setup): hardware checks and the model choice, from our measured results (FACTS.md, 16 Dec 2026:
 * "vLLM vs Ollama vs llama.cpp on a rented A40", "Qwen4 on the GPUs offices buy", "Qwen4 in FP8 on vLLM, one
 * L40S", "Industry suites round 2"). Speeds are total tokens ("word-pieces") per second for all users together;
 * quality is the average score (out of 100) on our industry test suites, called "office-task tests" on screen.
 */
export interface ModelOption {
  id: string;
  name: string;
  runner: string;
  minGpuGb: number;
  needsVllm: boolean;
  bestFor: string;
  evidence: string;
}

export const MODEL_OPTIONS: ModelOption[] = [
  {
    id: "qwen4-35b-a3b-int4-vllm",
    name: "Qwen4 35B-A3B 4-bit on vLLM",
    runner: "vLLM",
    minGpuGb: 32,
    needsVllm: true,
    bestFor: "8+ people at once",
    evidence:
      "Speed with 16 people asking at once, in word-pieces per second for everyone together: A40 505, L40S 720, RTX 6000 Ada 776, RTX 5090 1,101, H100 1,703. Quality: 91.0 out of 100 on our office-task tests.",
  },
  {
    id: "qwen4-35b-a3b-fp8-vllm",
    name: "Qwen4 35B-A3B FP8 on vLLM (clinics)",
    runner: "vLLM",
    minGpuGb: 48,
    needsVllm: true,
    bestFor: "clinics on 48 GB cards",
    evidence:
      "Scored 97.0 out of 100 on our clinic tests (the 4-bit version: 92.6), including writing consultation notes. On one L40S it served 16 people at once at 567 word-pieces per second and reads documents up to about 48,000 words.",
  },
  {
    id: "qwen4-35b-a3b-q4-llamacpp",
    name: "Qwen4 35B-A3B on llama.cpp (Q4 GGUF)",
    runner: "llama.cpp",
    minGpuGb: 22,
    needsVllm: false,
    bestFor: "1–4 people",
    evidence:
      "Speed for one person, in word-pieces per second: A40 96, RTX 4090 70 (with shorter documents only). Runs on older cards such as the Tesla P40. Quality: 90.6 out of 100 on our office-task tests.",
  },
  {
    id: "gpt-oss-120b-mxfp4",
    name: "gpt-oss-120b, MXFP4",
    runner: "vLLM or llama.cpp",
    minGpuGb: 80,
    needsVllm: false,
    bestFor: "the highest quality",
    evidence:
      "Highest quality on our office-task tests (95.8 out of 100), but the model file is 63 GB and needs an 80 GB card.",
  },
];

/** vLLM needs a 2017-or-newer GPU; Pascal cards (P40, P100, GTX 10xx) get llama.cpp. */
export function vllmCapable(gpuName: string): boolean {
  return !/\b(P\d{2,3}|GTX ?10\d0|Titan X)\b/i.test(gpuName);
}

export interface Fit {
  option: ModelOption;
  fits: boolean;
  recommended: boolean;
  why: string;
  /** For the recommended option: why this one, in plain words (also when another option scores higher). */
  reason?: string;
}

export function recommend(hw: Pick<Hardware, "gpus">, peopleAtOnce: number): Fit[] {
  const best = [...hw.gpus].sort((a, b) => b.memoryTotalMb - a.memoryTotalMb)[0];
  const gb = best ? Math.round(best.memoryTotalMb / 1024) : 0;
  const vllm = best ? vllmCapable(best.name) : false;
  const fits = MODEL_OPTIONS.map((o): Fit => {
    const memOk = gb >= o.minGpuGb;
    const ok = memOk && (!o.needsVllm || vllm);
    return {
      option: o,
      fits: ok,
      recommended: false,
      why: !best
        ? "no GPU found on this server"
        : !memOk
          ? `needs a ${o.minGpuGb} GB card; the largest here has ${gb} GB`
          : o.needsVllm && !vllm
            ? `${best.name} is too old for vLLM`
            : `fits ${best.name} (${gb} GB)`,
    };
  });
  const pick =
    peopleAtOnce >= 8
      ? (fits.find((f) => f.fits && f.option.id === "qwen4-35b-a3b-int4-vllm") ?? fits.find((f) => f.fits))
      : (fits.find((f) => f.fits && f.option.id === "qwen4-35b-a3b-q4-llamacpp") ?? fits.find((f) => f.fits));
  if (pick) {
    pick.recommended = true;
    const better = fits.filter((f) => f !== pick && /quality/i.test(f.option.evidence)).map((f) => f.option);
    const higherButTooBig = better.find(
      (o) => o.id === "gpt-oss-120b-mxfp4" && !fits.find((f) => f.option === o)?.fits,
    );
    pick.reason =
      (peopleAtOnce >= 8
        ? `Recommended for ${peopleAtOnce} people at once: it is the fastest option that fits this server's card.`
        : `Recommended for ${peopleAtOnce} ${peopleAtOnce === 1 ? "person" : "people"} at once: it fits this server's card with room to spare and is simple to run.`) +
      (higherButTooBig ? " gpt-oss-120b scores higher, but it needs an 80 GB card." : "") +
      (pick.option.id !== "qwen4-35b-a3b-fp8-vllm" && fits.find((f) => f.option.id === "qwen4-35b-a3b-fp8-vllm")?.fits
        ? " For a clinic, the FP8 option scores higher on clinic tests and fits too."
        : "");
  }
  return fits;
}

export interface Check {
  label: string;
  value: string;
  status: "pass" | "warn" | "fail";
}

export function hardwareChecks(hw: Hardware): Check[] {
  const best = [...hw.gpus].sort((a, b) => b.memoryTotalMb - a.memoryTotalMb)[0];
  const gb = best ? Math.round(best.memoryTotalMb / 1024) : 0;
  const ramGb = Math.round(hw.ramTotalMb / 1024);
  return [
    {
      label: "Graphics card",
      value: best
        ? `${hw.gpus.length}× ${best.name}, ${gb} GB${best.driver ? ` · driver ${best.driver}` : ""}`
        : (hw.gpuNote ?? "none found"),
      status: gb >= 22 ? "pass" : best ? "warn" : "fail",
    },
    { label: "Processor", value: `${hw.cpus} cores · ${hw.cpuModel}`, status: hw.cpus >= 8 ? "pass" : "warn" },
    { label: "Memory", value: `${ramGb} GB`, status: ramGb >= 32 ? "pass" : ramGb >= 16 ? "warn" : "fail" },
    {
      label: "Free disk",
      value: hw.diskFreeGb === null ? "unknown" : `${hw.diskFreeGb} GB`,
      status: hw.diskFreeGb === null ? "warn" : hw.diskFreeGb >= 100 ? "pass" : hw.diskFreeGb >= 40 ? "warn" : "fail",
    },
  ];
}
