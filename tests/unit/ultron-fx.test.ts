/** The CEO's Ultron voice effect: OpenUltron's ultron_voice.fx() ported sample for sample. */
import { describe, expect, it } from "vitest";
import { ultronFx } from "@/components/ceo/ultron-voice";

const sr = 24000;
const tone = Float32Array.from({ length: sr }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 220 * i) / sr));

describe("ultronFx", () => {
  it("is OpenUltron's self-test: same length, peak 0.9, and actually changes the sound", () => {
    const y = ultronFx(tone, sr);
    expect(y.length).toBe(tone.length);
    expect(Math.max(...y.map(Math.abs))).toBeCloseTo(0.9, 5);
    expect(y.some((v, i) => Math.abs(v - tone[i]) > 0.01)).toBe(true);
  });

  it("leaves the voice clean at 0 and doesn't touch the input", () => {
    const copy = tone.slice();
    expect(Array.from(ultronFx(tone, sr, 0))).toEqual(Array.from(tone));
    ultronFx(tone, sr, 2);
    expect(Array.from(tone)).toEqual(Array.from(copy));
  });

  it("matches values computed by OpenUltron's Python fx() (numpy/scipy) for an impulse", () => {
    const x = new Float32Array(1200);
    x[0] = 1;
    const y = ultronFx(x, sr, 1);
    // From: uv.fx(np.eye(1, 1200)[0].astype(np.float32), 24000, 1) in OpenUltron's ultron_voice.py
    const python: [number, number][] = [[0, 0.8999999761581421], [1, 0.0016165000852197409], [10, 0.010310901328921318], [204, 0.10903995484113693], [408, 0.05452035740017891], [504, 0.19082126021385193], [612, 0.027260178700089455]];
    for (const [i, v] of python) expect(y[i], `sample ${i}`).toBeCloseTo(v, 6);
  });
});
