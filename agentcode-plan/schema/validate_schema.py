import json, re, sys
import yaml
from jsonschema import Draft202012Validator, FormatChecker

base = '/home/hatch/workspace/tubot-runtime-plan/'
schema = json.load(open(base + 'audit-ledger.schema.json'))
Draft202012Validator.check_schema(schema)
print('schema itself: valid Draft 2020-12')
print('format assertion: ENABLED (FormatChecker passed to the validator; '
      'timestamp ranges are enforced by the schema pattern, format is defense in depth)')

text = open(base + 'DEFINITIVE_PLAN.md').read()
block = re.findall(r'```yaml\n(.*?)\n```', text, re.S)[0]
doc = yaml.safe_load(block)

v = Draft202012Validator(schema, format_checker=FormatChecker())
errors = sorted(v.iter_errors(doc), key=lambda e: list(e.absolute_path))
if not errors:
    print('fixture: VALIDATES against the schema')
else:
    print(f'fixture: {len(errors)} error(s)')
    for e in errors[:25]:
        path = '/'.join(str(p) for p in e.absolute_path) or '(root)'
        print(f' - at {path}: {e.message[:220]}')
    sys.exit(1)
