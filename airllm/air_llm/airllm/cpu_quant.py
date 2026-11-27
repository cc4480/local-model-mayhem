"""CPU-only quantization guards for AirLLM.

bitsandbytes 0.50+ has CPU kernels, but transformers' AutoHfQuantizer path for
bitsandbytes still assumes CUDA for `create_quantized_param`. AirLLM already
dequantizes its own on-disk shards on CPU, so we skip that path there.
"""
from __future__ import annotations

import torch

BNB_METHODS = {"bitsandbytes", "bnb"}


def skip_bnb_hf_quantizer(quantization_config, device) -> bool:
    """Return True when AutoHfQuantizer must be skipped on this CPU runtime."""
    if quantization_config is None:
        return False
    if torch.device(device).type != "cpu":
        return False
    if isinstance(quantization_config, dict):
        method = str(quantization_config.get("quant_method", "")).strip().lower()
    else:
        method = str(getattr(quantization_config, "quant_method", "")).strip().lower()
    return method in BNB_METHODS
