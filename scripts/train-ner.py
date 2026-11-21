#!/usr/bin/env python3
"""Fine-tune a small NER model for the four PII types the trust path masks.

Usage: python scripts/train-ner.py --model <hf-checkpoint> --out <dir> [--epochs 3]

Data: CoNLL-2003 (PER/ORG/LOC) plus synthetic PII sentences built from the
tenant Contact fixtures (PERSON/ADDRESS/DOB). No fixture name is hardcoded;
records are read from the fixture file at runtime. Labels are mapped to the
nine-tag BIO schema consumed by cli/onnx-ner.ts.
"""
import argparse
import json
import random
from pathlib import Path

from datasets import Dataset, load_dataset
from transformers import (
    AutoModelForTokenClassification,
    AutoTokenizer,
    DataCollatorForTokenClassification,
    Trainer,
    TrainingArguments,
    set_seed,
)
import numpy as np
import evaluate

LABELS = ["O"] + [f"{prefix}-{entity}" for entity in ("PERSON", "ORGANIZATION", "ADDRESS", "DOB")
                  for prefix in ("B", "I")]
LABEL2ID = {label: i for i, label in enumerate(LABELS)}
ID2LABEL = {i: label for label, i in LABEL2ID.items()}
CONLL_MAP = {
    "B-PER": "B-PERSON", "I-PER": "I-PERSON",
    "B-ORG": "B-ORGANIZATION", "I-ORG": "I-ORGANIZATION",
    "B-LOC": "B-ADDRESS", "I-LOC": "I-ADDRESS",
    "B-MISC": "O", "I-MISC": "O",
}
FIXTURES = Path("/home/saul/Music/tuff/coral-cloud-main/data/data-Contact-large.json")
SEED = 42
MAX_LENGTH = 128
TEMPLATES = (
    "Please contact {person} in {city} about the booking.",
    "My name is {person} and I live at {street}, {city}.",
    "Send the invoice to {person} at {street}, {city}.",
    "{person} was born on {dob} and lives in {city}.",
    "The customer {person} with date of birth {dob} called today.",
    "Hello, my name is {person}. I am in {city}.",
)


def tags_for(words, labels):
    return {"tokens": words, "ner_tags": [LABEL2ID[label] for label in labels]}


def load_pii_rows(limit):
    records = json.loads(FIXTURES.read_text()).get("records", [])
    rows = []
    for record in records[:limit]:
        first, last = record.get("FirstName"), record.get("LastName")
        street, city = record.get("MailingStreet"), record.get("MailingCity")
        if not all([first, last, street, city]):
            continue
        dob = record.get("Birthdate") or record.get("Birth_Date__c") or "1990-04-12"
        rows.append({"person": f"{first} {last}", "street": street, "city": city, "dob": dob})
    return rows


def synthetic_rows(rows):
    rng = random.Random(SEED)
    out = []
    fields = (("street", "ADDRESS"), ("person", "PERSON"), ("city", "ADDRESS"), ("dob", "DOB"))
    for row in rows:
        template = rng.choice(TEMPLATES)
        words = template.format(**row).split()
        labels = ["O"] * len(words)
        index = 0
        while index < len(words):
            current = words[index].strip(".,;:!?").lower()
            matched = False
            for field, entity in fields:
                pieces = [piece.strip(".,;:!?").lower() for piece in row[field].split()]
                if not pieces or pieces[0] != current:
                    continue
                if [word.strip(".,;:!?").lower() for word in words[index:index + len(pieces)]] != pieces:
                    continue
                labels[index] = f"B-{entity}"
                for offset in range(1, len(pieces)):
                    labels[index + offset] = f"I-{entity}"
                index += len(pieces)
                matched = True
                break
            if not matched:
                index += 1
        cleaned = [word.strip(".,;:!?") for word in words]
        # Drop empty punctuation-only tokens produced by stripping.
        pairs = [(word, label) for word, label in zip(cleaned, labels) if word]
        out.append(tags_for([word for word, _ in pairs], [label for _, label in pairs]))
    return out


def build_dataset(limit):
    from huggingface_hub import hf_hub_download
    # Resolve the dataset's Parquet conversion through the hub API - no fixed
    # local path and no script-based loader (removed in datasets 5).
    conll = load_dataset("parquet", data_files={
        split: hf_hub_download(
            repo_id="conll2003", repo_type="dataset", revision="refs/convert/parquet",
            filename=f"conll2003/{split}/0000.parquet")
        for split in ("train", "test")
    })
    features = conll["train"].features["ner_tags"].feature.names

    def convert(batch):
        words = batch["tokens"]
        labels = []
        for tag in batch["ner_tags"]:
            name = features[tag]
            labels.append(CONLL_MAP.get(name, "O"))
        return tags_for(words, labels)

    train = conll["train"].map(convert, batched=False, remove_columns=conll["train"].column_names)
    test = conll["test"].map(convert, batched=False, remove_columns=conll["test"].column_names)
    extra = synthetic_rows(load_pii_rows(limit))
    train = Dataset.from_list(list(train) + extra)
    return train, Dataset.from_list(list(test)), len(extra)


def tokenize_and_align(batch, tokenizer):
    tokenized = tokenizer(batch["tokens"], is_split_into_words=True, truncation=True, max_length=MAX_LENGTH)
    aligned = []
    for index, labels in enumerate(batch["ner_tags"]):
        word_ids = tokenized.word_ids(batch_index=index)
        previous = None
        current = []
        for word_id in word_ids:
            if word_id is None:
                current.append(-100)
            elif word_id != previous:
                current.append(labels[word_id])
            else:
                current.append(-100)
            previous = word_id
        aligned.append(current)
    tokenized["labels"] = aligned
    return tokenized


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--epochs", type=int, default=3)
    parser.add_argument("--fixtures", type=int, default=992)
    args = parser.parse_args()

    set_seed(SEED)
    train, test, synthetic_count = build_dataset(args.fixtures)
    tokenizer = AutoTokenizer.from_pretrained(args.model)
    train = train.map(tokenize_and_align, batched=True, fn_kwargs={"tokenizer": tokenizer},
                      remove_columns=train.column_names)
    test = test.map(tokenize_and_align, batched=True, fn_kwargs={"tokenizer": tokenizer},
                    remove_columns=test.column_names)

    model = AutoModelForTokenClassification.from_pretrained(
        args.model, num_labels=len(LABELS), id2label=ID2LABEL, label2id=LABEL2ID,
        ignore_mismatched_sizes=True)
    seqeval = evaluate.load("seqeval")

    def compute_metrics(prediction):
        logits, labels = prediction
        predictions = np.argmax(logits, axis=2)
        true, pred = [], []
        for row, label_row in zip(predictions, labels):
            true.append([ID2LABEL[label] for label, tag in zip(label_row, row) if tag != -100 and label != -100])
            pred.append([ID2LABEL[tag] for label, tag in zip(label_row, row) if tag != -100 and label != -100])
        result = seqeval.compute(predictions=pred, references=true)
        return {"precision": result["overall_precision"], "recall": result["overall_recall"],
                "f1": result["overall_f1"]}

    training_args = TrainingArguments(
        output_dir=args.out,
        num_train_epochs=args.epochs,
        per_device_train_batch_size=16,
        per_device_eval_batch_size=16,
        learning_rate=5e-5,
        weight_decay=0.01,
        warmup_steps=int(0.1 * (len(train) // 16) * args.epochs),
        eval_strategy="epoch",
        save_strategy="epoch",
        save_total_limit=1,
        load_best_model_at_end=True,
        metric_for_best_model="f1",
        report_to=[],
        seed=SEED,
    )
    trainer = Trainer(
        model=model,
        args=training_args,
        train_dataset=train,
        eval_dataset=test,
        processing_class=tokenizer,
        data_collator=DataCollatorForTokenClassification(tokenizer),
        compute_metrics=compute_metrics,
    )
    trainer.train()
    trainer.save_model(args.out)
    tokenizer.save_pretrained(args.out)
    print(json.dumps({"synthetic_rows": synthetic_count, "train_rows": len(train), "test_rows": len(test)}))


if __name__ == "__main__":
    main()
