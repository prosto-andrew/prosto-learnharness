"""The skill remains a portable folder, not an integration with the app."""

from __future__ import annotations

import ast
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True
REPO = Path(__file__).resolve().parents[2]
SKILL = REPO / "skills" / "learnharness"
GOLDEN = REPO / "tests" / "fixtures" / "golden-data"


def snapshot(root):
    return {
        path.relative_to(root).as_posix(): (path.read_bytes(), path.stat().st_mtime_ns) if path.is_file() else None
        for path in root.rglob("*")
    }


class SkillFolderTest(unittest.TestCase):
    def test_portable_frontmatter_and_local_reference(self):
        text = (SKILL / "SKILL.md").read_text(encoding="utf-8")
        frontmatter = text.split("---", 2)[1]
        fields = dict(line.split(": ", 1) for line in frontmatter.strip().splitlines())
        self.assertEqual(fields["name"], SKILL.name)
        self.assertTrue(0 < len(fields["description"]) <= 1024)
        self.assertTrue(0 < len(fields["compatibility"]) <= 500)
        self.assertEqual(fields["license"], "AGPL-3.0-only")
        self.assertLess(len(text.splitlines()), 500)
        self.assertIn("references/data-format.md", text)
        self.assertTrue((SKILL / "references" / "data-format.md").is_file())
        self.assertIn("Never modify LearnHarness's data", text)
        self.assertIn("archival view", text)
        self.assertNotIn("/Users/amos/", text)

    def test_license_is_bundled_for_a_standalone_copy(self):
        self.assertEqual((SKILL / "LICENSE").read_bytes(), (REPO / "LICENSE").read_bytes())
        self.assertIn("GNU AFFERO GENERAL PUBLIC LICENSE", (SKILL / "LICENSE").read_text(encoding="utf-8"))

    def test_python_syntax_supports_declared_minimum(self):
        for script in (SKILL / "scripts").glob("*.py"):
            with self.subTest(script=script.name):
                ast.parse(script.read_text(encoding="utf-8"), filename=str(script), feature_version=(3, 10))

    def test_supported_format_versions_match_app_contracts(self):
        chat_contract = (REPO / "src" / "core" / "contracts" / "chat.ts").read_text(encoding="utf-8")
        graph_contract = (REPO / "src" / "core" / "contracts" / "graph.ts").read_text(encoding="utf-8")
        chat_match = re.search(r"export\s+const\s+CURRENT_CHAT_VERSION\s*=\s*(\d+)\s*;", chat_contract)
        graph_match = re.search(r"export\s+const\s+CURRENT_GRAPH_FORMAT_VERSION\s*=\s*(\d+)\s*;", graph_contract)
        self.assertIsNotNone(chat_match, "CURRENT_CHAT_VERSION not found in src/core/contracts/chat.ts")
        self.assertIsNotNone(graph_match, "CURRENT_GRAPH_FORMAT_VERSION not found in src/core/contracts/graph.ts")
        scripts_dir = SKILL / "scripts"
        sys.path.insert(0, str(scripts_dir))
        try:
            data_spec = importlib.util.spec_from_file_location("lh_drift_data", scripts_dir / "_data.py")
            data_mod = importlib.util.module_from_spec(data_spec)
            data_spec.loader.exec_module(data_mod)
            graph_spec = importlib.util.spec_from_file_location("lh_drift_graph", scripts_dir / "graph.py")
            graph_mod = importlib.util.module_from_spec(graph_spec)
            graph_spec.loader.exec_module(graph_mod)
        finally:
            sys.path.remove(str(scripts_dir))
        self.assertEqual(data_mod.SUPPORTED_CHAT_VERSION, int(chat_match.group(1)))
        self.assertEqual(data_mod.SUPPORTED_GRAPH_VERSION, int(graph_match.group(1)))
        self.assertEqual(graph_mod.SUPPORTED_GRAPH_VERSION, int(graph_match.group(1)))

    def test_reader_vocabulary_matches_app(self):
        def source(relative):
            return (REPO / "src" / relative).read_text(encoding="utf-8")
        def names(text, pattern):
            match = re.search(pattern, text, re.S)
            self.assertIsNotNone(match, pattern)
            return set(re.findall(r'"([a-z0-9_-]+)"', match.group(1)))
        scripts_dir = SKILL / "scripts"
        sys.path.insert(0, str(scripts_dir))
        try:
            spec = importlib.util.spec_from_file_location("lh_drift_sessions", scripts_dir / "sessions.py")
            sessions = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(sessions)
        finally:
            sys.path.remove(str(scripts_dir))
        pending, native = source("core/pending.ts"), source("core/native-messages.ts")
        known = {
            "QUESTION_TOOLS": names(pending, r"QUESTION_TOOLS = \[(.*?)\]"),
            "TOGGLEABLE_TOOLS": names(pending, r"TOGGLEABLE_TOOLS = \[(.*?)\]"),
            "QUERY_SESSIONS_TOOL": names(pending, r"QUERY_SESSIONS_TOOL = (.*?);"),
            "GREP_SESSIONS_TOOL": names(source("agent/tools/grep-sessions.ts"), r"GREP_SESSIONS_TOOL = (.*?);"),
            "sendToUserTool": names(native, r"SEND_TO_USER_TOOL = (.*?);"),
        }
        catalog = re.search(r"CONVERSATION_TOOL_NAMES = Object\.freeze\(\[(.*?)\] as const\)",
                            source("agent/teacher-agent.ts"), re.S)
        self.assertIsNotNone(catalog)
        block = re.sub(r"//[^\n]*|/\*.*?\*/", "", catalog.group(1), flags=re.S)
        self.assertEqual(set(re.findall(r"\b([A-Z_]{4,}|sendToUserTool)\b", block)), set(known))
        spreadable = "|".join(set(known) - {"sendToUserTool"})
        entry_shape = rf'"[a-z0-9_-]+"|(?:\.\.\.)?(?:{spreadable})|sendToUserTool\.name'
        for entry in filter(None, (part.strip() for part in block.split(","))):
            self.assertTrue(re.fullmatch(entry_shape, entry), f"unrecognized catalog entry: {entry}")
        tools = set(re.findall(r'"([a-z0-9_-]+)"', block)).union(*known.values())
        tools |= names(source("agent/tools/show-image.ts"), r"name: (.*?),")
        # Tools can be registered without joining the catalog (show_image is), so
        # every declared name counts too: a `name:` directly followed by `label:`.
        declaring = ["agent/tools.ts", "agent/teacher-agent.ts",
                     *(f"agent/tools/{path.name}" for path in sorted((REPO / "src" / "agent" / "tools").glob("*.ts")))]
        texts = [source(relative) for relative in declaring]
        constants = dict(re.findall(r'\bconst\s+([A-Z][A-Z0-9_]*)\s*=\s*"([a-z0-9_-]+)"',
                                    "\n".join([pending, native, *texts])))
        declared = set()
        for value in re.findall(r"\bname:\s*([^\s,{}]+),\s*label:", "\n".join(texts)):
            if value.startswith('"'):
                declared.add(value.strip('"'))
            else:
                self.assertIn(value, constants, f"unresolved tool name: {value}")
                declared.add(constants[value])
        self.assertTrue(declared, "no tool declarations found")
        # Service tools of helpers and subagents; they never appear in a conversation.
        service_tools = {"find_candidates", "pdf_extract", "pdf_info", "pdf_search", "web_fetch_pdf"}
        self.assertEqual(service_tools - declared, set(), "stale service tool exception")
        tools |= declared - service_tools
        self.assertEqual(tools - sessions.LEARNING_TOOLS - sessions.OPERATION_TOOLS, set(),
                         "add the tool to LEARNING_TOOLS or OPERATION_TOOLS in sessions.py, "
                         "or to service_tools in this test")
        self.assertEqual(known["QUESTION_TOOLS"], sessions.QUESTION_TOOLS)
        self.assertEqual(names(native, r"customType:\s*\n(.*?);"), sessions.MARKERS)
        for tool, relative in {"problem": "agent/tool-execute.ts", "conclude": "core/contracts/chat.ts",
                               "probe_done": "core/contracts/probe.ts", "send_to_user": "agent/tools/send-to-user.ts"}.items():
            self.assertTrue(any(ack in source(relative) for ack in sessions.ACK_TEXT[tool]),
                            f"the acknowledgment text in ACK_TEXT[{tool!r}] no longer matches src/{relative}")

    def test_guidance_names_credentials_prose_carriers_and_notes(self):
        skill = (SKILL / "SKILL.md").read_text(encoding="utf-8")
        reference = (SKILL / "references" / "data-format.md").read_text(encoding="utf-8")
        guard = (REPO / "src/agent/tools/fs-shared.ts").read_text(encoding="utf-8")
        stores = set(re.findall(r'"([a-z-]+-credentials\.json)"', guard))
        self.assertEqual(len(stores), 3,
                         f"sign-in stores in src/agent/tools/fs-shared.ts: {sorted(stores)}; update both skill files "
                         "(SKILL.md and references/data-format.md)")
        for name in stores | {"auth.json"}:
            self.assertIn(name, skill)
            self.assertIn(name, reference)
        for phrase in ("send_to_user", "grep_sessions", "query_sessions", "temporary file outside the data folder",
                       "[Console]::OutputEncoding = [Text.Encoding]::UTF8"):
            self.assertIn(phrase, skill)
        for phrase in ("send_to_user", "core-plugin-data/session-notes/", "`images`", "**Add to Notes**", "`quotes`"):
            self.assertIn(phrase, reference)

    def test_copied_skill_runs_outside_repository_and_creates_no_cache_or_data(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            skill = base / "standalone" / "learnharness"
            data = base / "learning-data"
            elsewhere = base / "unrelated-working-directory"
            elsewhere.mkdir()
            shutil.copytree(SKILL, skill)
            shutil.copytree(GOLDEN, data)
            before_skill = snapshot(skill)
            before_data = snapshot(data)
            env = dict(os.environ)
            env.pop("PYTHONDONTWRITEBYTECODE", None)
            env.pop("PYTHONPATH", None)
            commands = [
                ("sessions.py", ["list"]),
                ("sessions.py", ["read", "chat_mv27rrra_feff23b6"]),
                ("sessions.py", ["read", "chat_mv293wv5_10656952"]),
                ("sessions.py", ["read", "chat_mv293wv5_10656952", "--include-agent-thinking", "--include-operations"]),
                ("graph.py", ["sessions"]),
                ("graph.py", ["propositions"]),
                ("graph.py", ["find", "*"]),
                ("graph.py", ["chains"]),
                ("graph.py", ["chains", "--node", "n_nonexistent"]),
            ]
            for filename, arguments in commands:
                for output_format in ("markdown", "json"):
                    with self.subTest(script=filename, arguments=arguments, format=output_format):
                        # Deliberately omit -B here: the entrypoints must disable
                        # bytecode before importing their helper on their own.
                        completed = subprocess.run(
                            [sys.executable, str(skill / "scripts" / filename), "--data-dir", str(data), "--format", output_format, *arguments],
                            cwd=elsewhere, env=env, capture_output=True, text=True, encoding="utf-8", timeout=30,
                        )
                        self.assertEqual(completed.returncode, 0, completed.stderr)
                        self.assertTrue(completed.stdout.strip())
                        if output_format == "json":
                            result = json.loads(completed.stdout)
                            self.assertEqual(result["data_dir"], str(data.resolve()))
                        else:
                            self.assertIn(str(data.resolve()), completed.stdout)
            self.assertEqual(snapshot(skill), before_skill)
            self.assertEqual(snapshot(data), before_data)
            self.assertEqual(list(elsewhere.iterdir()), [])

    def test_plugin_skill_frontmatter_and_closed_catalog_note(self):
        folder = REPO / "skills" / "learnharness-plugins"
        text = (folder / "SKILL.md").read_text(encoding="utf-8")
        fields = dict(line.split(": ", 1) for line in text.split("---", 2)[1].strip().splitlines())
        self.assertEqual(fields["name"], folder.name)
        self.assertIn("Use when", fields["description"])
        self.assertLessEqual(len(fields["description"]), 1024)
        release = text.split("## Release and get discovered", 1)[1].split("\n## ", 1)[0]
        self.assertIn("LH_ENABLE_PLUGIN_CATALOG=1", release)
        self.assertIn("docs/plugin-authoring.md#install-a-prebuilt-package", release)
        # The note is a wrapped blockquote: its line breaks and `>` markers are not part of the text.
        self.assertIn("source the user named and trusts", " ".join(re.sub(r"^>", "", release, flags=re.M).split()))
        catalog = (REPO / "src/server/community-plugin-catalog.ts").read_text(encoding="utf-8")
        self.assertIn('process.env.LH_ENABLE_PLUGIN_CATALOG === "1"', catalog)

    def test_local_links_and_anchors_resolve(self):
        def prose(page):
            fenced = r"^[ \t]*(`{3,}|~{3,}).*?^[ \t]*\1[ \t]*$"
            return re.sub(fenced, "", page.read_text(encoding="utf-8"), flags=re.M | re.S)
        def anchors(page):
            headings = re.findall(r"^#{1,6} +(.+?) *$", prose(page), re.M)
            return {re.sub(r"[^\w -]", "", heading.lower()).replace(" ", "-") for heading in headings}
        checked = 0
        for page in sorted((REPO / "skills").rglob("*.md")):
            for link in re.findall(r"\]\(\s*<?([^\s)>]+)", prose(page)):
                if re.match(r"(https?|mailto):", link, re.I):
                    continue
                checked += 1
                path, _, anchor = link.partition("#")
                target = page.parent / path if path else page
                with self.subTest(file=page.relative_to(REPO).as_posix(), link=link):
                    self.assertTrue(target.exists(), "missing target")
                    if anchor and target.suffix == ".md":
                        self.assertIn(anchor, anchors(target), "missing heading")
        self.assertGreater(checked, 0, "no local links found")


if __name__ == "__main__":
    unittest.main()
