#!/usr/bin/env python3
"""Export a fine-tuned token-classification checkpoint to a tract-compatible
int8 ONNX model, matching the deployed export path (Optimum + dynamic quant).

Usage: python scripts/export-ner-onnx.py --model <dir> --out <file.onnx>
"""
import argparse
import shutil
from pathlib import Path

from onnxruntime.quantization import QuantType, quantize_dynamic
from optimum.exporters.onnx import main_export

# The deployed engine was exported at opset 14; keep the same contract.
OPSET = 14


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    output = Path(args.out)
    work = output.parent / (output.stem + "_export")
    if work.exists():
        shutil.rmtree(work)
    main_export(args.model, work, task="token-classification", opset=OPSET,
                do_validation=False)
    quantize_dynamic(str(work / "model.onnx"), str(output), weight_type=QuantType.QInt8)
    shutil.rmtree(work)
    print(f"exported {output} ({output.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
