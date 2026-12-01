import base64
import contextlib
import importlib.machinery
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest
from unittest import mock


def load_module():
    path = Path(__file__).resolve().with_name("agy-usage")
    loader = importlib.machinery.SourceFileLoader("agy_usage", str(path))
    spec = importlib.util.spec_from_loader("agy_usage", loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


agy_usage = load_module()

SUCCESS = {
    "conversation_id": "c1", "status": "SUCCESS", "response": "", "num_turns": 0,
    "command": {"name": "usage", "data": {"description": "", "groups": [
        {"name": "Gemini Models", "buckets": [
            {"id": "a", "name": "Weekly Limit Remaining", "window": "weekly",
             "remaining_fraction": 0.0018, "reset_time": "2026-12-05T14:50:47Z"},
            {"id": "b", "name": "Five Hour Limit Remaining", "window": "5h",
             "remaining_fraction": 1, "reset_time": "2026-11-30T17:30:54Z"},
            {"id": "c", "name": "Off", "window": "weekly", "remaining_fraction": 0.5,
             "disabled": True},
        ]},
        {"name": "Claude and GPT models", "buckets": [
            {"id": "d", "name": "Weekly Limit Remaining", "window": "weekly",
             "remaining_fraction": 0, "reset_time": "2026-12-05T17:13:19Z"},
        ]},
    ]}},
}


class ParseUsageTest(unittest.TestCase):
    def test_reads_groups_and_buckets(self):
        result = agy_usage.parse_usage("work", "log line\n" + json.dumps(SUCCESS) + "\n")
        self.assertTrue(result["ok"])
        self.assertEqual([g["name"] for g in result["groups"]],
                         ["Gemini Models", "Claude and GPT models"])
        weekly, five_hour = result["groups"][0]["buckets"]
        self.assertEqual(weekly, {"name": "Weekly", "window": "weekly",
                                  "remainingPercent": 0.2,
                                  "resetTime": "2026-12-05T14:50:47Z"})
        self.assertEqual(five_hour["remainingPercent"], 100.0)
        self.assertEqual(result["groups"][1]["buckets"][0]["remainingPercent"], 0.0)

    def test_classifies_signed_out_error(self):
        out = json.dumps({"status": "ERROR", "error": "UNAUTHENTICATED: please sign in"})
        result = agy_usage.parse_usage("personal", out)
        self.assertEqual((result["ok"], result["errorKind"]), (False, "signed_out"))

    def test_other_error_is_generic(self):
        result = agy_usage.parse_usage("p", json.dumps({"status": "ERROR", "error": "boom"}))
        self.assertEqual(result["errorKind"], "error")

    def test_detects_usage_answered_as_prompt(self):
        out = json.dumps({"status": "SUCCESS", "response": "Here is", "num_turns": 2})
        self.assertEqual(agy_usage.parse_usage("p", out)["errorKind"], "answered_as_prompt")

    def test_detects_changed_format(self):
        changed = json.loads(json.dumps(SUCCESS))
        changed["command"]["data"] = {"buckets": []}
        result = agy_usage.parse_usage("p", json.dumps(changed))
        self.assertEqual(result["errorKind"], "format_changed")

    def test_no_json_returns_none(self):
        self.assertIsNone(agy_usage.parse_usage("p", "not json at all"))

    def test_all_disabled_buckets_are_not_treated_as_format_changed(self):
        disabled_only = {
            "status": "SUCCESS",
            "command": {"name": "usage", "data": {"groups": [
                {"name": "Gemini Models", "buckets": [
                    {"id": "off", "name": "Weekly", "window": "weekly", "disabled": True}
                ]}
            ]}},
        }
        result = agy_usage.parse_usage("p", json.dumps(disabled_only))
        self.assertEqual(result, {"profile": "p", "ok": True, "errorKind": None, "error": None, "groups": []})

    def test_invalid_buckets_with_no_disabled_still_report_format_changed(self):
        broken = {
            "status": "SUCCESS",
            "command": {"name": "usage", "data": {"groups": [
                {"name": "Gemini Models", "buckets": [{"name": "Weekly"}]}
            ]}},
        }
        result = agy_usage.parse_usage("p", json.dumps(broken))
        self.assertEqual(result["errorKind"], "format_changed")

    def test_error_status_with_empty_message_falls_back_to_stderr(self):
        out = json.dumps({"status": "ERROR", "error": ""})
        signed_out = agy_usage.parse_usage("p", out, "ERR: HTTP 401 unauthorized\n")
        self.assertEqual(signed_out["errorKind"], "signed_out")
        self.assertEqual(signed_out["error"], "ERR: HTTP 401 unauthorized")

        generic = agy_usage.parse_usage("p", out, "first line\nfatal failure\n")
        self.assertEqual(generic["errorKind"], "error")
        self.assertEqual(generic["error"], "fatal failure")

    def test_error_status_with_whitespace_message_searches_full_stderr(self):
        out = json.dumps({"status": "ERROR", "error": "   \t  "})
        signed_out = agy_usage.parse_usage(
            "p",
            out,
            "UNAUTHENTICATED on line 1\nsomething generic on line 2\n",
        )
        self.assertEqual(signed_out["errorKind"], "signed_out")
        self.assertEqual(signed_out["error"], "something generic on line 2")


class ParseBucketAndRegexTest(unittest.TestCase):
    def test_parse_bucket_rejects_non_finite_and_bool_and_clamps(self):
        self.assertIsNone(agy_usage.parse_bucket({"remaining_fraction": float("nan")}))
        self.assertIsNone(agy_usage.parse_bucket({"remaining_fraction": float("inf")}))
        self.assertIsNone(agy_usage.parse_bucket({"remaining_fraction": float("-inf")}))
        self.assertIsNone(agy_usage.parse_bucket({"remaining_fraction": True}))
        self.assertEqual(agy_usage.parse_bucket({"name": "Weekly", "remaining_fraction": -0.2})["remainingPercent"], 0.0)
        self.assertEqual(agy_usage.parse_bucket({"name": "Weekly", "remaining_fraction": 1.5})["remainingPercent"], 100.0)

    def test_signed_out_regex_word_boundaries(self):
        self.assertIsNone(agy_usage.SIGNED_OUT_RE.search("opened dialog in terminal"))
        self.assertIsNone(agy_usage.SIGNED_OUT_RE.search("analog in progress"))
        self.assertIsNone(agy_usage.SIGNED_OUT_RE.search("catalog index failed"))
        self.assertIsNotNone(agy_usage.SIGNED_OUT_RE.search("please sign in first"))
        self.assertIsNotNone(agy_usage.SIGNED_OUT_RE.search("please log in first"))
        self.assertIsNotNone(agy_usage.SIGNED_OUT_RE.search("please login again"))
        self.assertIsNotNone(agy_usage.SIGNED_OUT_RE.search("run agy --login"))

    def test_local_time_handles_nanosecond_and_short_fractional_seconds(self):
        formatted_ns = agy_usage.local_time("2026-12-07T13:31:00.123456789Z")
        self.assertRegex(formatted_ns, r"^\d{2}-\d{2} \d{2}:\d{2}$")

        formatted_short = agy_usage.local_time("2026-12-07T13:31:00.5Z")
        self.assertRegex(formatted_short, r"^\d{2}-\d{2} \d{2}:\d{2}$")

        self.assertEqual(agy_usage.local_time("not-a-timestamp"), "not-a-timestamp")
        self.assertEqual(agy_usage.local_time(None), "—")


class FrameTest(unittest.TestCase):
    def test_frame_round_trips_through_wrapped_lines(self):
        report = {"schema": 1, "profiles": [{"profile": "工作", "ok": True}]}
        lines = agy_usage.frame(report).splitlines()
        self.assertEqual((lines[0], lines[-1]), (agy_usage.FRAME_BEGIN, agy_usage.FRAME_END))
        self.assertTrue(all(len(line) <= agy_usage.FRAME_WIDTH for line in lines[1:-1]))
        decoded = json.loads(base64.b64decode("".join(lines[1:-1])).decode())
        self.assertEqual(decoded, report)


class DiscoveryAndSubprocessTest(unittest.TestCase):
    def test_discover_profiles_filters_invalid_entries(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "work-1").mkdir()
            (root / "_personal").mkdir()
            (root / "-bad").mkdir()
            (root / "bad.name").mkdir()
            (root / "plain_file").write_text("x", encoding="utf-8")
            with mock.patch.object(agy_usage, "PROFILE_ROOT", root):
                self.assertEqual(agy_usage.discover_profiles(), ["_personal", "work-1"])

    def test_query_profile_timeout_missing_launcher_and_env(self):
        def fake_run(cmd, **kwargs):
            self.assertEqual(kwargs["env"]["AGY_CLI_DISABLE_AUTO_UPDATE"], "true")
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(SUCCESS) + "\n", stderr="")

        with mock.patch.object(agy_usage.subprocess, "run", side_effect=fake_run):
            ok_result = agy_usage.query_profile("work")
        self.assertTrue(ok_result["ok"])

        with mock.patch.object(
            agy_usage.subprocess,
            "run",
            side_effect=subprocess.TimeoutExpired(cmd="agy", timeout=40),
        ):
            timed_out = agy_usage.query_profile("work")
        self.assertEqual((timed_out["ok"], timed_out["errorKind"]), (False, "timeout"))

        with mock.patch.object(
            agy_usage.subprocess,
            "run",
            side_effect=FileNotFoundError(2, "No such file or directory"),
        ):
            missing = agy_usage.query_profile("work")
        self.assertEqual((missing["ok"], missing["errorKind"]), (False, "launcher_missing"))

    def test_query_profile_classifies_non_json_stderr(self):
        proc = subprocess.CompletedProcess(["agy-profile", "work"], 1, stdout="", stderr="401 UNAUTHENTICATED")
        with mock.patch.object(agy_usage.subprocess, "run", return_value=proc):
            res = agy_usage.query_profile("work")
        self.assertEqual((res["ok"], res["errorKind"], res["error"]), (False, "signed_out", "401 UNAUTHENTICATED"))

    def test_build_report_handles_partial_failure(self):
        def fake_query(profile):
            if profile == "a":
                return {"profile": "a", "ok": True, "errorKind": None, "error": None, "groups": []}
            return agy_usage.failure("b", "error", "boom")

        with mock.patch.object(agy_usage, "query_profile", side_effect=fake_query):
            report = agy_usage.build_report(["a", "b"])
        self.assertEqual(report["schema"], 1)
        self.assertEqual([p["profile"] for p in report["profiles"]], ["a", "b"])
        self.assertTrue(report["profiles"][0]["ok"])
        self.assertFalse(report["profiles"][1]["ok"])


class MainCliTest(unittest.TestCase):
    def run_main(self, argv, root):
        out = io.StringIO()
        err = io.StringIO()
        with (
            mock.patch.object(agy_usage, "PROFILE_ROOT", root),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            code = agy_usage.main(argv)
        return code, out.getvalue(), err.getvalue()

    def test_help_returns_zero(self):
        with tempfile.TemporaryDirectory() as tmp:
            code, out, err = self.run_main(["--help"], Path(tmp))
        self.assertEqual(code, 0)
        self.assertIn("agy-usage --framed", out)
        self.assertEqual(err, "")

    def test_rejects_unknown_flags_and_missing_profiles_without_creating_dirs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "existing").mkdir()
            for bad_argv in [["--unknown"], ["-v"], ["--"], ["-bad"], ["typo"]]:
                code, out, err = self.run_main(bad_argv, root)
                self.assertEqual(code, 2, msg=f"argv={bad_argv}")
                self.assertEqual(out, "")
                self.assertTrue(err.strip(), msg=f"argv={bad_argv}")
            self.assertEqual(sorted(p.name for p in root.iterdir()), ["existing"])

    def test_agy_profile_shell_rejects_dash_prefixed_profile_without_creating_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            launcher = Path(__file__).resolve().with_name("agy-profile")
            res = subprocess.run(
                [str(launcher), "-bad"],
                env={"PATH": "/usr/bin:/bin", "AGY_PROFILE_ROOT": str(root)},
                capture_output=True,
                text=True,
            )
            self.assertEqual(res.returncode, 2)
            self.assertIn("Usage:", res.stderr)
            self.assertEqual(list(root.iterdir()), [])

    def test_main_json_and_framed_exit_codes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            code, _, err = self.run_main([], root)
            self.assertEqual(code, 2)
            self.assertIn("没有账号目录", err)

            (root / "work").mkdir()
            (root / "old").mkdir()

            def fake_ok(profile):
                return {"profile": profile, "ok": True, "errorKind": None, "error": None, "groups": []}

            with mock.patch.object(agy_usage, "query_profile", side_effect=fake_ok):
                code, out, _ = self.run_main(["--json", "work"], root)
            self.assertEqual(code, 0)
            self.assertEqual(json.loads(out)["profiles"][0]["profile"], "work")

            def fake_partial(profile):
                if profile == "work":
                    return {"profile": "work", "ok": True, "errorKind": None, "error": None, "groups": []}
                return agy_usage.failure("old", "signed_out", "401")

            with mock.patch.object(agy_usage, "query_profile", side_effect=fake_partial):
                code, out, _ = self.run_main(["--framed"], root)
            self.assertEqual(code, 1)
            lines = out.strip().splitlines()
            self.assertEqual((lines[0], lines[-1]), (agy_usage.FRAME_BEGIN, agy_usage.FRAME_END))
            decoded = json.loads(base64.b64decode("".join(lines[1:-1])).decode())
            self.assertEqual([p["profile"] for p in decoded["profiles"]], ["old", "work"])

    def test_empty_agy_profile_root_env_falls_back_to_home(self):
        with mock.patch.dict(os.environ, {"AGY_PROFILE_ROOT": ""}, clear=False):
            reloaded = load_module()
        self.assertEqual(reloaded.PROFILE_ROOT, Path.home() / ".agy-profiles")

        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.dict(os.environ, {"AGY_PROFILE_ROOT": tmp}, clear=False):
                reloaded_custom = load_module()
            self.assertEqual(reloaded_custom.PROFILE_ROOT, Path(tmp))


if __name__ == "__main__":
    unittest.main()
