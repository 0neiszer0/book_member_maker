"""Wave 25A static invariants: zero reloads, zero native dialogs, shared action helpers."""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TEMPLATES = ROOT / 'templates'
STATIC = ROOT / 'static'
LEGACY_DIALOG_FILES = {'quill-2-0-3.js', 'doc_view.html', 'doc_edit.html', 'seminar_vote.html', '_header.html'}
ACTION_SCRIPT = "filename='lms_action.js'"
DIALOG_CALL = re.compile(r'\b(alert|confirm|prompt)\(')


def _active_files(extra_skip=()):
    for base in (TEMPLATES, STATIC):
        for path in sorted(base.rglob('*')):
            if path.is_file() and path.suffix in {'.html', '.js'} and path.name not in extra_skip:
                yield path


def _read(path):
    return path.read_text(encoding='utf-8')


class ActionScriptWiringTest(unittest.TestCase):
    def test_lms_base_loads_action_script_only_outside_isolated_auth(self):
        text = _read(TEMPLATES / 'lms_base.html')
        match = re.search(r"\{% if not lms_isolated_auth\|default\(false\) %\}([^\n]*?lms_action\.js[^\n]*?)\{% endif %\}", text)
        self.assertIsNotNone(match, 'lms_action.js must be inside the non-isolated guard')
        before_navigation = match.group(1).index('lms_action.js') < match.group(1).index('lms_navigation.js')
        self.assertTrue(before_navigation, 'lms_action.js must load before lms_navigation.js')
        self.assertEqual(text.count('lms_action.js'), 1)

    def test_calendar_loads_action_script_for_guest_club_room_once(self):
        text = _read(TEMPLATES / 'integrated_calendar.html')
        self.assertEqual(text.count(ACTION_SCRIPT), 1, 'guest /club-room gets it; members inherit it from lms_base')
        guest = next(line for line in text.splitlines() if 'lms_action.js' in line)
        self.assertIn('{% if public_room %}', guest)
        self.assertIn(ACTION_SCRIPT, guest)
        self.assertLess(guest.index('lms_action.js'), guest.index('club_room.js'))

    def test_public_shell_stays_lightweight(self):
        self.assertNotIn('lms_action.js', _read(TEMPLATES / '_public_shell.html'))

    def test_helpers_are_exposed_and_ui_tokens_styled(self):
        script = _read(STATIC / 'lms_action.js')
        for name in ('lmsToast', 'lmsConfirm', 'lmsPrompt', 'lmsMutate', 'lmsRefreshSection', 'lmsUndoableDelete'):
            self.assertIn(f'window.{name} =', script)
        css = _read(STATIC / 'lms_ui_tokens.css')
        for selector in ('.lms-toast-stack', '.lms-toast-undo', '.lms-action-dialog', '.lms-action-dialog-actions', '.lms-readonly-copy-row'):
            self.assertIn(selector, css)
        self.assertNotIn('innerHTML', script)


class ZeroReloadInvariantTest(unittest.TestCase):
    def test_no_location_reload_in_templates_or_static(self):
        offenders = [f'{p.relative_to(ROOT)}:{n}' for p in _active_files()
                     for n, line in enumerate(_read(p).splitlines(), 1) if 'location.reload(' in line]
        self.assertEqual(offenders, [])

    def test_no_native_dialogs_outside_retired_legacy_and_vendored_quill(self):
        offenders = [f'{p.relative_to(ROOT)}:{n}' for p in _active_files(LEGACY_DIALOG_FILES)
                     for n, line in enumerate(_read(p).splitlines(), 1) if DIALOG_CALL.search(line)]
        self.assertEqual(offenders, [])

    def test_offline_page_uses_assign_and_empty_favicon(self):
        text = _read(TEMPLATES / 'offline.html')
        self.assertIn('<link rel="icon" href="data:,">', text)
        self.assertIn('window.location.assign(location.href)', text)
        self.assertNotIn('location.reload(', text)

    def test_isolated_applicant_portal_has_no_dependency_on_action_helpers(self):
        text = _read(TEMPLATES / 'applicant_result_portal.html')
        self.assertNotIn('lmsToast', text)
        self.assertNotIn('lmsConfirm', text)


if __name__ == '__main__':
    unittest.main()
