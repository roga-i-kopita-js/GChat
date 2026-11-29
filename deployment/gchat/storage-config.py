# Keep this program free of double quotes, backticks and dollar signs:
# deliver.sh sends its source as one double-quoted remote Python argument.
import base64
import json
import os
from pathlib import Path
import re
import sys
import tempfile

FIELDS = (
    'STORAGE_ENABLED', 'STORAGE_S3_BUCKET', 'STORAGE_S3_REGION',
    'STORAGE_NAMESPACE', 'STORAGE_ACTIVE_KEY_ID', 'STORAGE_ENCRYPTION_KEYS',
    'STORAGE_AWS_ACCESS_KEY_ID', 'STORAGE_AWS_SECRET_ACCESS_KEY',
    'STORAGE_AWS_SESSION_TOKEN',
)
IDENTITY = ('STORAGE_S3_BUCKET', 'STORAGE_S3_REGION', 'STORAGE_NAMESPACE')


def keyring(raw):
    keys = json.loads(raw)
    if not isinstance(keys, dict) or not keys:
        raise ValueError('Invalid keyring')
    seen = set()
    for key, encoded in keys.items():
        if not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', key) or not isinstance(encoded, str):
            raise ValueError('Invalid key')
        decoded = base64.b64decode(encoded, validate=True)
        if len(decoded) != 32 or base64.b64encode(decoded).decode() != encoded or encoded in seen:
            raise ValueError('Invalid key material')
        seen.add(encoded)
    return keys


def validate(values):
    enabled = values.get('STORAGE_ENABLED', '')
    if enabled == '':
        return {}
    if enabled == 'false':
        return {'STORAGE_ENABLED': 'false'}
    if enabled != 'true':
        raise ValueError('Invalid enable flag')
    result = {'STORAGE_ENABLED': 'true'}
    for name in FIELDS[1:]:
        value = values.get(name, '')
        if name == 'STORAGE_AWS_SESSION_TOKEN' and value == '':
            continue
        if not isinstance(value, str) or not value or value.strip() != value:
            raise ValueError('Missing or invalid field')
        if name != 'STORAGE_ENCRYPTION_KEYS' and (
            any(ord(char) < 32 or ord(char) == 127 for char in value)
            or chr(39) in value or chr(92) in value
        ):
            raise ValueError('Invalid single-line field')
        result[name] = value
    bucket = result['STORAGE_S3_BUCKET']
    if not re.fullmatch(r'[a-z0-9][a-z0-9-]{1,61}[a-z0-9]', bucket) or bucket.endswith('--x-s3'):
        raise ValueError('Invalid bucket')
    if not re.fullmatch(r'[a-z]{2}(?:-[a-z]+)+-\d+', result['STORAGE_S3_REGION']):
        raise ValueError('Invalid region')
    if not re.fullmatch(r'[a-z][a-z0-9-]{0,47}', result['STORAGE_NAMESPACE']):
        raise ValueError('Invalid namespace')
    keys = keyring(result['STORAGE_ENCRYPTION_KEYS'])
    if result['STORAGE_ACTIVE_KEY_ID'] not in keys:
        raise ValueError('Missing active key')
    result['STORAGE_ENCRYPTION_KEYS'] = json.dumps(keys, separators=(',', ':'))
    return result


def env_value(raw):
    value = raw.strip()
    if value.startswith(chr(39)):
        closing = value.find(chr(39), 1)
        if closing < 0:
            raise ValueError('Unsupported existing env value')
        parsed, tail = value[1:closing], value[closing + 1:].strip()
    elif value.startswith(chr(34)):
        parsed, end = json.JSONDecoder().raw_decode(value)
        tail = value[end:].strip()
    else:
        return re.split(r'\s+#', value, maxsplit=1)[0].rstrip()
    if tail and not tail.startswith('#'):
        raise ValueError('Invalid existing env value')
    return parsed


def apply(path, values, dialogs=None):
    incoming = validate(values)
    if dialogs is not None:
        keys = keyring(json.dumps(dialogs['keys']))
        if dialogs['active'] not in keys:
            raise ValueError('Invalid dialog active key')
        incoming.update({
            'DIALOGS_ENCRYPTION_KEYS': json.dumps(keys, separators=(',', ':')),
            'DIALOGS_ACTIVE_KEY_ID': dialogs['active'],
        })
    if not incoming:
        return
    if path.is_symlink() or not path.is_file():
        raise ValueError('Expected a regular backend env file')
    original = path.read_text().splitlines()
    previous = {}
    entries = []
    for line in original:
        match = re.fullmatch(r'\s*(?:export\s+)?((?:STORAGE|DIALOGS)_[A-Z0-9_]+)\s*=(.*)', line)
        name = match.group(1) if match else None
        if name in (*FIELDS, 'DIALOGS_ENCRYPTION_KEYS', 'DIALOGS_ACTIVE_KEY_ID'):
            if name in previous:
                raise ValueError('Duplicate existing field')
            previous[name] = env_value(match.group(2))
        entries.append((name, line))
    if incoming.get('STORAGE_ENABLED') == 'true':
        if previous.get('STORAGE_ENABLED') == 'true' or previous.get('STORAGE_ENCRYPTION_KEYS'):
            if any(previous.get(name) != incoming[name] for name in IDENTITY):
                raise ValueError('Existing Storage location must be preserved')
        if previous.get('STORAGE_ENCRYPTION_KEYS'):
            old = keyring(previous['STORAGE_ENCRYPTION_KEYS'])
            new = keyring(incoming['STORAGE_ENCRYPTION_KEYS'])
            if any(new.get(key) != value for key, value in old.items()):
                raise ValueError('Historical keys must be preserved')
        replaced = set(FIELDS)
    else:
        replaced = set(incoming)
    if dialogs is not None:
        if previous.get('DIALOGS_ENCRYPTION_KEYS'):
            old = keyring(previous['DIALOGS_ENCRYPTION_KEYS'])
            if any(dialogs['keys'].get(key) != value for key, value in old.items()):
                raise ValueError('Historical dialog keys must be preserved')
        replaced.update(('DIALOGS_ENCRYPTION_KEYS', 'DIALOGS_ACTIVE_KEY_ID'))
        storage_keys = incoming.get('STORAGE_ENCRYPTION_KEYS', previous.get('STORAGE_ENCRYPTION_KEYS'))
        enabled = incoming.get('STORAGE_ENABLED', previous.get('STORAGE_ENABLED'))
        if enabled == 'true' and storage_keys and set(keyring(storage_keys).values()) & set(dialogs['keys'].values()):
            raise ValueError('Storage and dialog keys must be independent')
    lines = [line for name, line in entries if name not in replaced]
    quote = chr(39)
    lines += [name + '=' + quote + value + quote for name, value in incoming.items()]
    fd, temporary = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as output:
            output.write('\n'.join(lines) + '\n')
            output.flush()
            os.fsync(output.fileno())
        os.chmod(temporary, 0o600)
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


if __name__ == '__main__':
    try:
        if sys.argv[1] == 'prepare':
            json.dump(validate(os.environ), sys.stdout)
        elif sys.argv[1] == 'apply':
            state = json.load(sys.stdin)
            apply(Path(sys.argv[2]), state['storage'], state['dialogs'])
        else:
            raise ValueError('Unknown mode')
    except Exception:
        sys.exit('Storage deployment configuration validation or update failed')
