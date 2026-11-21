#!/usr/bin/env python3
"""Export a fine-tuned token-classification checkpoint to a tract-compatible
int8 ONNX model. Mirrors the input/output contract of cli/onnx-ner.ts.

Usage: python scripts/export-ner-onnx.py --model <dir> --out <file.onnx>
"""
import argparse
from pathlib import Path

import torch
from onnxruntime.quantization import QuantType, quantize_dynamic
from transformers import AutoModelForTokenClassification, AutoTokenizer

# The deployed engine was exported at opset 14; keep the same contract.
OPSET = 14
# Fixed sample shape only for tracing; both dimensions are exported dynamic.
TRACE_LENGTH = 16


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    tokenizer = AutoTokenizer.from_pretrained(args.model)
    model = AutoModelForTokenClassification.from_pretrained(args.model).eval()
    output = Path(args.out)
    fp32 = output.with_suffix(".fp32.onnx")

    input_ids = torch.ones((1, TRACE_LENGTH), dtype=torch.long)
    attention_mask = torch.ones_like(input_ids)
    token_type_ids = torch.zeros_like(input_ids)
    torch.onnx.export(
        model,
        (input_ids, attention_mask, token_type_ids),
        str(fp32),
        input_names=["input_ids", "attention_mask", "token_type_ids"],
        output_names=["logits"],
        dynamic_axes={
            "input_ids": {0: "batch_size", 1: "sequence_length"},
            "attention_mask": {0: "batch_size", 1: "sequence_length"},
            "token_type_ids": {0: "batch_size", 1: "sequence_length"},
            "logits": {0: "batch_size", 1: "sequence_length"},
        },
        opset_version=OPSET,
        do_constant_folding=True,
    )
    # tract cannot analyse Flatten(axis=2) on a dynamic sequence dimension.
    # It is equivalent to Reshape([-1, hidden_size]) for the BERT encoder.
    import onnx
    from onnx import TensorProto, helper
    graph_model = onnx.load(str(fp32))
    for node in graph_model.graph.node:
        if node.op_type != "Flatten" or not any(attribute.i == 2 for attribute in node.attribute):
            continue
        shape_name = "encoder_reshape_shape"
        graph_model.graph.initializer.append(helper.make_tensor(
            shape_name, TensorProto.INT64, [2], [-1, model.config.hidden_size]))
        node.op_type = "Reshape"
        del node.attribute[:]
        node.input.append(shape_name)
    onnx.save(graph_model, str(fp32))

    quantize_dynamic(str(fp32), str(output), weight_type=QuantType.QInt8)
    fp32.unlink()
    print(f"exported {output} ({output.stat().st_size} bytes, {model.config.num_labels} labels)")


if __name__ == "__main__":
    main()
