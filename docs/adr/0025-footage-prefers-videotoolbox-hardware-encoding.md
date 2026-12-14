# Footage prefers VideoToolbox hardware encoding

The annotation app seeks by frame number in a constant 60 fps H.264 MP4. The
libx264 encode can take almost as long as the original broadcast on an Apple M1.

On macOS, `pb_tokei.convert` first tries `h264_videotoolbox` with `-allow_sw 0`.
The encode itself tests hardware availability without an extra FFmpeg invocation.
If the encoder fails, conversion retries once in a fresh temporary file with
libx264 at preset `fast` and CRF 18. The retry logs the hardware error and resets
progress to indeterminate until FFmpeg reports the new attempt's progress.
VideoToolbox can also drop frames while FFmpeg exits with 0, which leaves a
timestamp gap. Conversion compares the output's frame count with its duration
and treats a dropped frame as a failed encode.
Cancellation stops the conversion. Other platforms and
`PB_TOKEI_FORCE_LIBX264=1` go directly to libx264.

VideoToolbox uses a 30-frame GOP with B-frames disabled. With B-frames enabled,
the M1 inserted keyframes before the 30-frame boundary. The tested hardware
output decodes as 8-bit 4:2:0 and starts at PTS 0 even with MP4 edit lists ignored.

On a 30-second 1080p AV1 broadcast sample, `-q:v 70` gave SSIM 0.99385
against the source, compared with 0.99438 for libx264. The hardware output
was 1.39 times the libx264 size. Quality 69 reduced the size to 1.25 times
the baseline and lowered SSIM to 0.99328. Initial runs on the loaded M1
ranged from 27 to 48 fps for libx264 and 55 to 187 fps for VideoToolbox at
quality 70.

## Consequences

- A file converted before that check may hold a gap. It is not reconverted, because a new SHA-256 would detach its ball labels and caches. `FrameReader` reads frame `n` at `n / 60` s across the gap.
- The freshness check still skips existing conversions, so their [Layer 1 cache keys](0019-vision-tasks-may-run-on-a-serverless-gpu.md#4-the-layer-1-key-uses-a-content-hash-of-the-video) stay valid. A fresh or forced encode can change the video SHA-256 and miss the old Vision Task cache entries.
- [ADR 0023](0023-standalone-signed-and-notarised-macos-dmg.md) still applies. The DMG uses the operator's FFmpeg and libx264 remains the software fallback.
