# The Landmark model

Auto-detect finds the court with a network trained on broadcasts, then refits it to the painted tape ([ADR 0032](adr/0032-landmarks-are-found-by-a-network-and-refitted-to-the-tape.md)). This page gives its scores against the line search it replaced, and says how to train and score the next one.

## Test scores

Scored once, on the 9 test tournaments. "Before" is the line search of ADR 0031.

| Test frames | Solved before | Solved now | Points placed wrong before | Points placed wrong now |
| --- | ---: | ---: | ---: | ---: |
| Main View (65) | 31% | **98%** | 10.6% | **0%** |
| Sideline View (62) | 13% | **97%** | 0% | **0%** |
| Other angles (3) | 0% | 33% | 20% | 8.7% |

The target was 95% of Main View and 90% of Sideline View frames solved, with under 1% of points wrong. On the 23 frames with no court, the line search found one false court and the model found none. Placed points that are right lie 1.2 px (Main View) and 1.3 px (Sideline View) from the label, at the median.

The same frames, damaged:

| Damage | Main View before | Main View now | Sideline View before | Sideline View now |
| --- | ---: | ---: | ---: | ---: |
| Motion blur | 15% | **91%** | 19% | **58%** |
| Compression | 18% | **98%** | 13% | **97%** |
| Dark and noisy | 31% | **98%** | 55% | **98%** |
| Partly covered | 23% | **94%** | 11% | **94%** |

Of the points placed on damaged frames, 17.6% were wrong in the Main View before and 0.1% now; in the Sideline View, 1.8% before and none now. Under motion blur the tape rarely backs the court, so only 7% (Main View) and 12% (Sideline View) of Landmarks are placed. The rest are only expected, and the operator clicks them. A sharper frame is the better choice.

## The benchmark

The dataset holds 39 broadcasts, each from a different tournament: 26 to train on, 4 to choose with and 9 to test on. The split is by tournament and was fixed before any frame was looked at (`scripts/landmarks/broadcasts.py`). Never move a tournament out of the test split, and never tune on it.

| Split | Main View | Sideline View | Other angles | No court |
| --- | ---: | ---: | ---: | ---: |
| Train | 210 | 183 | 12 | 81 |
| Validation | 26 | 35 | 6 | 21 |
| Test | 65 | 62 | 3 | 23 |

A Landmark is right within 10 px on a 1920 × 1080 frame. A frame is solved when every Landmark in shot is offered and right, so there is nothing to fix. No clicks help either detector.

The test frames are also scored damaged in four ways: motion blur, 360p low-quality compression, darkness and noise, and patches that hide parts of the court.

### What the scores don't show

- **The labels are drafted by machine.** A first model proposed each court, `court_fit` refitted it to the tape, and Claude checked every frame by eye and clicked the few it got wrong. The same `court_fit` is part of the detector, so an error they share doesn't show in the scores, and the median error in pixels flatters the detector.
- **A person found one such error.** The project's owner looked over the 197 validation and test labels and marked 28 as off. The fit's one-term lens left them 3 to 7 px off the tape, and up to 38 px near the frame's edge. `court_fit` now has a two-term lens, every frame was labelled again, and Claude checked the new validation and test labels magnified. The owner then looked over the corrected labels and accepted them.
- **Some hard frames are missing.** 49 of the 776 frames have no label and count for neither detector: too few Landmarks are in shot, the lines can't be made out, or the picture is a crossfade or a replay graphic.
- **There are few frames from other angles,** and the app doesn't use them.

## Train and score a model

Footage, labels and weights are private. Labels live in `databases/landmark_labels/`, frames in `footage/landmark-frames/`. Training runs on Modal and needs the `pb-tokei-worker-r2` secret.

```bash
cd scripts/landmarks
python fetch_clips.py CLIPS            # 16 clips of 2 s from each broadcast
python clip_frames.py CLIPS FRAMES     # the middle frame of each clip
python dataset.py FRAMES LABELS/labels LABELS/review.json DATASET
modal run train.py --dataset DATASET --out RUN --steps 5500 --synthetic 0.35
python benchmark.py FRAMES DATASET val RUN/val.json RUN/predictions.json
```

Choose with `val`. Score `test` once, at the end. To label a new broadcast, add it to `broadcasts.py`, run `train.py --weights KEY` to predict its frames, then `auto_labels.py`, and check the result with `check_page.py`. For a frame it gets wrong, add clicks to `LABELS/clicks.json`, or the name of a clean frame from the same unmoving camera.

To ship a model, put its sha256 in `src/pb_tokei/landmark_model.py`. If the network itself changed, update the fingerprint in `tests/test_landmark_model.py` too. `train.py` has already stored the weights at `landmark-training/<sha256>/weights.pth` in private R2.
