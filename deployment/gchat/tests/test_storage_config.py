import base64
import json
import os
from pathlib import Path
import runpy
import shlex
import shutil
import subprocess
import tempfile
import unittest

SOURCE = Path(__file__).resolve().parents[1]
SCRIPT = SOURCE / 'storage-config.py'
CONFIG = runpy.run_path(str(SCRIPT))
OLD = base64.b64encode(bytes(range(32))).decode()
NEW = base64.b64encode(bytes(range(32, 64))).decode()
DIALOG = base64.b64encode(bytes(range(64, 96))).decode()


def settings(**changes):
    return {
        'STORAGE_ENABLED': 'true',
        'STORAGE_S3_BUCKET': 'gchat-synthetic-bucket',
        'STORAGE_S3_REGION': 'eu-north-1',
        'STORAGE_NAMESPACE': 'prod',
        'STORAGE_ACTIVE_KEY_ID': 'one',
        'STORAGE_ENCRYPTION_KEYS': json.dumps({'one': OLD}),
        'STORAGE_AWS_ACCESS_KEY_ID': 'synthetic-aws-key',
        'STORAGE_AWS_SECRET_ACCESS_KEY': 'synthetic-aws-secret',
        **changes,
    }


class StorageDeliveryTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='gchat-storage-config-')
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.path = self.root / 'backend.env'
        self.original = "# keep comment\nDATABASE_URL='postgresql://synthetic.invalid/db'\n"
        self.path.write_text(self.original)
        self.path.chmod(0o600)

    def apply(self, values, dialogs=None):
        CONFIG['apply'](self.path, values, dialogs)

    def env(self):
        return dict(line.split('=', 1) for line in self.path.read_text().splitlines() if '=' in line)

    def test_preserve_and_disable_do_not_require_secrets(self):
        self.apply(settings())
        before = self.path.read_bytes()
        self.apply({})
        self.assertEqual(self.path.read_bytes(), before)
        self.apply({'STORAGE_ENABLED': 'false'})
        values = self.env()
        self.assertEqual(values['STORAGE_ENABLED'], "'false'")
        self.assertIn(OLD, values['STORAGE_ENCRYPTION_KEYS'])
        self.assertEqual(values['STORAGE_AWS_SECRET_ACCESS_KEY'], "'synthetic-aws-secret'")

    def test_enable_preserves_other_settings_and_protects_permissions(self):
        self.path.chmod(0o644)
        self.apply(settings(STORAGE_AWS_SECRET_ACCESS_KEY='literal$no-interpolation`value'))
        self.assertTrue(self.path.read_text().startswith(self.original))
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.env()['STORAGE_AWS_SECRET_ACCESS_KEY'], "'literal$no-interpolation`value'")

    def test_partial_and_invalid_configuration_never_changes_env(self):
        for field in settings():
            with self.subTest(field=field):
                invalid = settings()
                invalid.pop(field)
                if field == 'STORAGE_ENABLED':
                    self.apply(invalid)
                else:
                    with self.assertRaises((ValueError, TypeError)):
                        self.apply(invalid)
                self.assertEqual(self.path.read_text(), self.original)
        for changes in [
            {'STORAGE_ENABLED': 'yes'}, {'STORAGE_S3_BUCKET': 'invalid/bucket'},
            {'STORAGE_S3_REGION': 'not-a-region'}, {'STORAGE_NAMESPACE': 'prod/../local'},
            {'STORAGE_ACTIVE_KEY_ID': 'missing'}, {'STORAGE_ENCRYPTION_KEYS': '{}'},
            {'STORAGE_ENCRYPTION_KEYS': json.dumps({'one': NEW, 'alias': NEW})},
            {'STORAGE_ENCRYPTION_KEYS': json.dumps({'one': 'bad'})},
            {'STORAGE_AWS_SECRET_ACCESS_KEY': "invalid'quote"},
            {'STORAGE_AWS_SESSION_TOKEN': 'bad\ninjected=value'},
        ]:
            with self.subTest(changes=changes):
                with self.assertRaises((ValueError, TypeError)):
                    self.apply(settings(**changes))
                self.assertEqual(self.path.read_text(), self.original)

    def test_rotation_preserves_history_and_rejects_reassignment(self):
        self.apply(settings())
        self.apply(settings(STORAGE_ACTIVE_KEY_ID='two', STORAGE_ENCRYPTION_KEYS=json.dumps({'one': OLD, 'two': NEW})))
        before = self.path.read_bytes()
        for keys in [{'two': NEW}, {'one': NEW, 'two': OLD}]:
            with self.assertRaises(ValueError):
                self.apply(settings(STORAGE_ACTIVE_KEY_ID='two', STORAGE_ENCRYPTION_KEYS=json.dumps(keys)))
            self.assertEqual(self.path.read_bytes(), before)

    def test_location_changes_are_rejected_even_after_disable(self):
        self.apply(settings())
        for enabled in ['true', 'false']:
            self.apply({'STORAGE_ENABLED': enabled} if enabled == 'false' else settings())
            for field, replacement in [
                ('STORAGE_S3_BUCKET', 'another-bucket'),
                ('STORAGE_S3_REGION', 'eu-west-1'), ('STORAGE_NAMESPACE', 'other'),
            ]:
                before = self.path.read_bytes()
                with self.assertRaises(ValueError):
                    self.apply(settings(**{field: replacement}))
                self.assertEqual(self.path.read_bytes(), before)

    def test_optional_session_token_is_removed_with_new_permanent_credentials(self):
        self.apply(settings(STORAGE_AWS_SESSION_TOKEN='synthetic-session-token'))
        self.assertIn('STORAGE_AWS_SESSION_TOKEN', self.env())
        self.apply(settings())
        self.assertNotIn('STORAGE_AWS_SESSION_TOKEN', self.env())

    def test_existing_quotes_comments_and_export_are_respected(self):
        self.path.write_text(self.original + '  export STORAGE_ENABLED = true # enabled\n' +
                             '\n'.join(name + '=' + json.dumps(value) for name, value in settings().items() if name != 'STORAGE_ENABLED') + '\n')
        self.apply(settings())
        self.assertEqual(self.env()['STORAGE_NAMESPACE'], "'prod'")
        self.assertTrue(self.path.read_text().startswith(self.original))

    def test_duplicate_or_unreadable_historical_settings_fail_closed(self):
        for suffix in ["STORAGE_ENCRYPTION_KEYS='bad'\n", 'STORAGE_ENABLED=true\nSTORAGE_ENABLED=false\n']:
            self.path.write_text(self.original + suffix)
            with self.assertRaises(ValueError):
                self.apply(settings())
            self.assertEqual(self.path.read_text(), self.original + suffix)

    def test_symlink_is_not_replaced_or_followed(self):
        linked = self.root / 'linked.env'
        linked.symlink_to(self.path)
        with self.assertRaises(ValueError):
            CONFIG['apply'](linked, settings())
        self.assertEqual(self.path.read_text(), self.original)

    def test_dialog_and_storage_updates_are_atomic_on_either_history_error(self):
        dialogs = {'keys': {'dialog': DIALOG}, 'active': 'dialog'}
        self.apply(settings(), dialogs)
        before = self.path.read_bytes()
        for values, dialog_values in [
            (settings(STORAGE_ENCRYPTION_KEYS=json.dumps({'one': NEW})), {'keys': {'dialog': DIALOG, 'new': NEW}, 'active': 'new'}),
            (settings(STORAGE_AWS_SECRET_ACCESS_KEY='changed'), {'keys': {'dialog': NEW}, 'active': 'dialog'}),
            (settings(), {'keys': {'dialog': DIALOG, 'shared': OLD}, 'active': 'shared'}),
        ]:
            with self.assertRaises(ValueError):
                self.apply(values, dialog_values)
            self.assertEqual(self.path.read_bytes(), before)

    def test_preserve_storage_still_rotates_dialog_keys(self):
        self.apply(settings())
        self.apply({}, {'keys': {'dialog': DIALOG}, 'active': 'dialog'})
        self.assertEqual(self.env()['STORAGE_ENABLED'], "'true'")
        self.assertIn(DIALOG, self.env()['DIALOGS_ENCRYPTION_KEYS'])

    def test_invalid_local_secrets_are_never_printed(self):
        result = subprocess.run(['python3', str(SCRIPT), 'prepare'],
                                env={**os.environ, **settings(STORAGE_ENCRYPTION_KEYS='private-invalid-secret')},
                                text=True, capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, '')
        self.assertNotIn('private-invalid-secret', result.stderr)

    def test_real_remote_shell_quoting_does_not_expose_or_interpret_secrets(self):
        code = SCRIPT.read_text()
        for unsafe in ['"', '$', '`']:
            self.assertNotIn(unsafe, code)
        payload = {'storage': settings(STORAGE_AWS_SECRET_ACCESS_KEY='literal$secret`value'),
                   'dialogs': {'keys': {'dialog': DIALOG}, 'active': 'dialog'}}
        command = 'python3 -c "' + code + '" apply ' + shlex.quote(str(self.path))
        result = subprocess.run(['sh', '-c', command], input=json.dumps(payload), text=True, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout + result.stderr, '')
        self.assertEqual(self.env()['STORAGE_AWS_SECRET_ACCESS_KEY'], "'literal$secret`value'")

    @unittest.skipUnless(shutil.which('docker'), 'Docker Compose is unavailable')
    def test_compose_delivers_literal_values_only_to_app(self):
        self.apply(settings(STORAGE_AWS_SECRET_ACCESS_KEY='literal$secret`value'))
        compose_env = self.root / 'compose.env'
        compose_env.write_text('POSTGRES_DB=test\nPOSTGRES_USER=test\nPOSTGRES_PASSWORD=test\nREDIS_PASSWORD=test\n')
        env = {**os.environ, 'GCHAT_SHARED_DIR': str(self.root), 'GCHAT_IMAGE': 'gchat:synthetic'}
        env.pop('DATABASE_URL', None)
        result = subprocess.run([
            'docker', 'compose', '--env-file', str(self.path), '--env-file', str(compose_env),
            '-f', str(SOURCE / 'compose.yaml'), '--profile', 'tools', '--profile', 'infrastructure',
            'config', '--format', 'json',
        ], env=env, capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        services = json.loads(result.stdout)['services']
        # config escapes literal dollars again in its reusable serialized output:
        # https://github.com/docker/compose/blob/v5.6.1/cmd/compose/config.go#L182-L184
        self.assertEqual(services['app']['environment']['STORAGE_AWS_SECRET_ACCESS_KEY'], 'literal$$secret`value')
        self.assertEqual(services['app']['environment']['STORAGE_ENABLED'], 'true')
        self.assertEqual(set(services['migrate']['environment']), {'DATABASE_URL'})
        for name in ['postgres', 'redis', 'coturn']:
            self.assertFalse(any(key.startswith('STORAGE_') for key in services[name].get('environment', {})))


if __name__ == '__main__':
    unittest.main()
