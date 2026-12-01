SwiftF0 and ONNX Runtime Web distribution

The following assets are from the SwiftF0 author's browser demo at commit
1ffc621afa141bc6a14a3677bddf38896b43e309:
https://github.com/swift-f0/swift-f0.github.io

model.onnx                  src/model.onnx (SwiftF0 v0.3.0, MIT)
SWIFT-F0-LICENSE.txt        LICENSE
ort.wasm.min.mjs            src/ort/ort.wasm.min.mjs (ONNX Runtime Web v1.29.0)
ort-wasm-simd-threaded.mjs  src/ort/ort-wasm-simd-threaded.mjs
ort-wasm-simd-threaded.wasm src/ort/ort-wasm-simd-threaded.wasm
LICENSE.txt                src/ort/LICENSE.txt (MIT)
ThirdPartyNotices.txt      src/ort/ThirdPartyNotices.txt

BarMaker's capture.js and pitch-worker.mjs connect those assets to the editor.
The model runs locally in a single-threaded WASM worker.
