import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from flask import Flask, session, url_for
from session_cookie import QuietRefreshSessionInterface
from static_assets import install_static_assets, validate_static_assets


class StaticAssetReleaseTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.app = Flask(__name__, root_path=str(self.root), static_folder='static')
        self.manifest = self.release({'lms.css': b'body{color:black}', 'fonts/Test.woff2': b'font'})

    def release(self, contents):
        files = {name: {'sha256': hashlib.sha256(data).hexdigest(), 'bytes': len(data)} for name, data in contents.items()}
        digest = hashlib.sha256(''.join(name+'\0'+files[name]['sha256']+'\n' for name in sorted(files)).encode()).hexdigest()
        manifest = dict(schema=1, revision='a'*40, digest=digest, prefix='_v/'+digest, files=files)
        for name, data in contents.items():
            for path in [self.root/'static'/name, self.root/'static'/manifest['prefix']/name]:
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(data)
        (self.root/'asset-manifest.json').write_text(json.dumps(manifest), encoding='utf-8')
        return manifest

    def test_versioned_urls_preserve_queries_and_relative_fonts(self):
        install_static_assets(self.app)
        with self.app.test_request_context():
            prefix = '/static/'+self.manifest['prefix']+'/'
            self.assertEqual(url_for('static', filename='lms.css', v='7'), prefix+'lms.css?v=7')
            self.assertEqual(url_for('static', filename='fonts/Test.woff2', _external=True), 'http://localhost'+prefix+'fonts/Test.woff2')
            self.assertEqual(url_for('static', filename='private.txt'), '/static/private.txt')
            self.assertEqual(url_for('static', filename=self.manifest['prefix']+'/lms.css'), prefix+'lms.css')
        with self.app.test_client() as client:
            self.assertEqual(client.get(prefix+'fonts/Test.woff2', buffered=True).data, b'font')

    def test_missing_manifest_keeps_original_urls(self):
        (self.root/'asset-manifest.json').unlink()
        install_static_assets(self.app)
        with self.app.test_request_context():
            self.assertEqual(url_for('static', filename='lms.css'), '/static/lms.css')

    def test_source_or_versioned_mismatch_falls_back(self):
        for path in [self.root/'static/lms.css', self.root/'static'/self.manifest['prefix']/'lms.css']:
            original = path.read_bytes()
            path.write_bytes(b'changed')
            with self.assertRaises(ValueError):
                validate_static_assets(self.app)
            install_static_assets(self.app)
            with self.app.test_request_context():
                self.assertEqual(url_for('static', filename='lms.css'), '/static/lms.css')
            path.write_bytes(original)

    def test_malformed_manifest_does_not_break_application_start(self):
        for content in ['[]', '{', '{"schema":1,"digest":null,"files":[]}']:
            (self.root/'asset-manifest.json').write_text(content, encoding='utf-8')
            install_static_assets(self.app)
            self.assertNotIn('static_asset_release', self.app.extensions)

    def test_older_real_files_survive_new_release_without_aliasing(self):
        old_prefix = self.manifest['prefix']
        new = self.release({'lms.css': b'body{color:blue}'})
        install_static_assets(self.app)
        with self.app.test_client() as client:
            self.assertEqual(client.get('/static/'+old_prefix+'/lms.css', buffered=True).data, b'body{color:black}')
            self.assertEqual(client.get('/static/'+new['prefix']+'/lms.css', buffered=True).data, b'body{color:blue}')
            self.assertEqual(client.get('/static/_v/'+'0'*64+'/lms.css').status_code, 404)

    def test_verified_versioned_files_are_marked_immutable_even_for_retained_releases(self):
        old = self.manifest
        new = self.release({'lms.css': b'body{color:blue}', 'fonts/NotoSansKR-latin.woff2': b'font'})
        install_static_assets(self.app)

        @self.app.after_request
        def add_cookie_vary(response):
            response.headers['Vary'] = 'Cookie, Accept-Encoding' if response.mimetype == 'text/css' else 'Cookie'
            return response

        with self.app.test_client() as client:
            for prefix in (new['prefix'], old['prefix']):
                response = client.get('/static/' + prefix + '/lms.css')
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.headers['Cache-Control'], 'public, max-age=31536000, immutable')
                self.assertEqual(response.headers['X-App-Static-Immutable'], '1')
                self.assertEqual(response.headers['Vary'], 'Accept-Encoding')
                response.close()
            font = client.get('/static/' + new['prefix'] + '/fonts/NotoSansKR-latin.woff2')
            self.assertEqual(font.headers['X-App-Static-Immutable'], '1')
            self.assertNotIn('Vary', font.headers)
            font.close()
            head = client.head('/static/' + new['prefix'] + '/lms.css')
            self.assertEqual(head.headers['X-App-Static-Immutable'], '1')
            head.close()

    def test_session_save_preserves_immutability_only_without_set_cookie(self):
        self.app.secret_key = 'test-only'
        self.app.session_interface = QuietRefreshSessionInterface()
        install_static_assets(self.app)

        @self.app.before_request
        def read_session():
            if session.get('change_on_request'):
                session['changed'] = True

        path = '/static/' + self.manifest['prefix'] + '/lms.css'
        with self.app.test_client() as client:
            anonymous = client.head(path, buffered=True)
            self.assertEqual(anonymous.headers['X-App-Static-Immutable'], '1')
            self.assertNotIn('Cookie', anonymous.vary)
            self.assertNotIn('Set-Cookie', anonymous.headers)

            with client.session_transaction() as state:
                state['change_on_request'] = True
            modified = client.head(path, buffered=True)
            self.assertIn('Set-Cookie', modified.headers)
            self.assertIn('Cookie', modified.vary)
            self.assertNotIn('X-App-Static-Immutable', modified.headers)
            self.assertEqual(modified.headers['Cache-Control'], 'private, no-store')

    def test_unverified_static_responses_never_claim_immutability(self):
        new = self.release({'lms.css': b'body{color:blue}'})
        (self.root / 'static' / 'lms.css').write_bytes(b'body{color:blue}')
        install_static_assets(self.app)
        stray = self.root / 'static' / '_v' / ('b' * 64)
        stray.mkdir(parents=True)
        (stray / 'lms.css').write_bytes(b'old')
        (stray / 'notes.txt').write_bytes(b'private')
        outside = self.root / 'outside.css'
        outside.write_bytes(b'secret')
        symlinked = True
        try:
            (stray / 'link.css').symlink_to(outside)
        except (OSError, NotImplementedError):
            symlinked = False
        digest_only = self.root / 'static' / new['prefix'] / 'extra.css'
        digest_only.write_bytes(b'not in manifest')
        paths = [
            '/static/' + new['prefix'] + '/lms.css?v=1',
            '/static/_v/' + '0' * 64 + '/lms.css',
            '/static/_v/' + 'b' * 64 + '/notes.txt',
            '/static/_v/' + 'b' * 64 + '/missing.css',
            '/static/' + new['prefix'] + '/extra.css',
            '/static/lms.css',
        ]
        if symlinked:
            paths.append('/static/_v/' + 'b' * 64 + '/link.css')
        with self.app.test_client() as client:
            for path in paths:
                with self.subTest(path=path):
                    response = client.get(path)
                    self.assertNotIn('X-App-Static-Immutable', response.headers)
                    self.assertNotIn('immutable', response.headers.get('Cache-Control', ''))
                    response.close()
            post = client.post('/static/' + new['prefix'] + '/lms.css')
            self.assertNotIn('X-App-Static-Immutable', post.headers)
            ok = client.get('/static/_v/' + 'b' * 64 + '/lms.css')
            self.assertEqual(ok.headers['X-App-Static-Immutable'], '1')
            ok.close()
            post.close()

    def test_public_icons_use_immutable_urls_and_normalize_svg_line_endings(self):
        manifest = self.release({'icons/favicon.svg': b'<svg/>\n', 'icons/favicon-32.png': b'png'})
        (self.root/'static/icons/favicon.svg').write_bytes(b'<svg/>\r\n')
        install_static_assets(self.app)
        with self.app.test_request_context():
            self.assertEqual(url_for('static', filename='icons/favicon.svg'),
                             '/static/'+manifest['prefix']+'/icons/favicon.svg')
        with self.app.test_client() as client:
            response = client.get('/static/'+manifest['prefix']+'/icons/favicon.svg', buffered=True)
            self.assertEqual(response.mimetype, 'image/svg+xml')
            self.assertEqual(response.data, b'<svg/>\n')

    def test_icon_allowlist_does_not_publish_arbitrary_images_or_uploads(self):
        for name in ('icons/private.png', 'icons/member.svg', 'uploads/favicon.svg'):
            with self.subTest(name=name):
                self.release({name: b'private'})
                with self.assertRaises(ValueError):
                    validate_static_assets(self.app)

    def test_pwa_icons_exist_with_expected_dimensions_and_pass_allowlist(self):
        from PIL import Image
        repo_static = Path(__file__).resolve().parents[1] / 'static'
        for name, expected_size in (('icons/icon-192.png', (192, 192)), ('icons/icon-512.png', (512, 512))):
            with self.subTest(name=name):
                path = repo_static / name
                self.assertTrue(path.exists(), f'Missing {path}')
                with Image.open(path) as img:
                    self.assertEqual(img.format, 'PNG')
                    self.assertEqual(img.size, expected_size)
        manifest = self.release({'icons/icon-192.png': b'png192', 'icons/icon-512.png': b'png512'})
        install_static_assets(self.app)
        with self.app.test_request_context():
            self.assertEqual(url_for('static', filename='icons/icon-192.png'),
                             '/static/'+manifest['prefix']+'/icons/icon-192.png')
            self.assertEqual(url_for('static', filename='icons/icon-512.png'),
                             '/static/'+manifest['prefix']+'/icons/icon-512.png')

if __name__ == '__main__':
    unittest.main()
