// Local vision detector (faces).
// v0.1 uses Chrome's built-in Shape Detection API (FaceDetector) when the browser exposes it.
// Next milestone: replace with a small ONNX face model (e.g. BlazeFace / UltraFace) via ONNX Runtime Web,
// so it works everywhere and can be benchmarked.

let detector = null;

export function faceDetectorAvailable() {
  return typeof self.FaceDetector === 'function';
}

/** Returns face boxes in screenshot pixels. */
export async function detectFaces(bitmap) {
  if (!faceDetectorAvailable()) return { available: false, boxes: [] };
  try {
    detector ??= new self.FaceDetector({ fastMode: true, maxDetectedFaces: 20 });
    const faces = await detector.detect(bitmap);
    return { available: true, boxes: faces.map((f) => f.boundingBox) };
  } catch (err) {
    return { available: false, error: String(err), boxes: [] };
  }
}
