"""What the Landmark network is trained towards, starting from an ImageNet backbone."""

from __future__ import annotations

import torch
from torch import nn
from torch.nn import functional as F

from pb_tokei.landmark_network import LANDMARKS, LandmarkNetwork

BACKBONE = "convnext_tiny.fb_in22k_ft_in1k"

# A court looks the same turned 180 degrees, so the network may name it either way round.
TURN_LANDMARKS = [11 - i for i in range(12)]
TURN_LINES = [3, 2, 1, 0, 5, 4, 7, 6]


def imagenet_network() -> LandmarkNetwork:
    """A network ready to train: an ImageNet backbone, and a head that starts out seeing nothing."""
    import timm  # ty: ignore[unresolved-import]

    net = LandmarkNetwork()
    backbone = timm.create_model(BACKBONE, features_only=True, pretrained=True)
    net.backbone.load_state_dict(backbone.state_dict(), strict=True)
    last = net.head[-1]
    assert isinstance(last, nn.Conv2d) and last.bias is not None
    nn.init.constant_(last.bias, -4.6)
    return net


def loss(logits: torch.Tensor, target: torch.Tensor) -> torch.Tensor:
    """Penalty-reduced focal loss on Landmarks plus line cross-entropy, the better way round."""
    p = logits.float()

    def one(t: torch.Tensor) -> torch.Tensor:
        points, lines = t[:, :LANDMARKS], t[:, LANDMARKS:]
        prob = p[:, :LANDMARKS].sigmoid()
        log_p, log_not = F.logsigmoid(p[:, :LANDMARKS]), F.logsigmoid(-p[:, :LANDMARKS])
        hit = (points > 0.99).float()
        focal = -(hit * (1 - prob) ** 2 * log_p + (1 - hit) * (1 - points) ** 4 * prob**2 * log_not)
        landmark = focal.sum((1, 2, 3)) / hit.sum((1, 2, 3)).clamp_min(1)
        weight = 1 + 9 * lines
        bce = F.binary_cross_entropy_with_logits(p[:, LANDMARKS:], lines, reduction="none")
        return landmark + 5 * (bce * weight).mean((1, 2, 3))

    turned = target[:, TURN_LANDMARKS + [LANDMARKS + i for i in TURN_LINES]]
    return torch.minimum(one(target), one(turned)).mean()
