import importlib.util
from pathlib import Path
import signal
import subprocess
import sys
import unittest
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).parent))
spec = importlib.util.spec_from_file_location("start_project", Path(__file__).with_name("start.py"))
launcher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launcher)


class StartTest(unittest.TestCase):
    def setUp(self):
        self.tools = self.enterContext(patch.object(launcher.shutil, "which", return_value="/bin/tool"))
        self.setup = self.enterContext(patch.object(launcher, "create_environment"))
        self.enterContext(patch.object(launcher, "environment", return_value={"LOCAL": "value"}))
        self.run = self.enterContext(patch.object(launcher.subprocess, "run"))
        self.spawn = self.enterContext(patch.object(launcher.subprocess, "Popen"))
        self.kill = self.enterContext(patch.object(launcher.os, "killpg"))
        self.enterContext(patch("builtins.print"))

    def test_setup_order_and_failed_child_stops_both_process_groups(self):
        server = MagicMock(pid=101)
        web = MagicMock(pid=102)
        server.poll.return_value = 1
        self.spawn.side_effect = [server, web]
        with self.assertRaisesRegex(RuntimeError, "server exited with status 1"):
            launcher.start()
        commands = [call.args[0] for call in self.run.call_args_list]
        self.assertEqual(commands, [
            ["docker", "compose", "up", "-d", "--wait", "--wait-timeout", "240"],
            *[launcher.COMMANDS[name][1] for name in ("migrate", "seed", "provision")],
            ["npm", "ci"],
        ])
        for call in self.run.call_args_list:
            self.assertTrue(call.kwargs["check"])
            self.assertEqual(call.kwargs["env"], {"LOCAL": "value"})
        for call in self.spawn.call_args_list:
            self.assertTrue(call.kwargs["start_new_session"])
        self.assertEqual([call.args for call in self.kill.call_args_list], [(101, signal.SIGTERM), (102, signal.SIGTERM)])
        server.wait.assert_called_once_with(timeout=10)
        web.wait.assert_called_once_with(timeout=10)

    def test_setup_failure_never_starts_servers(self):
        self.run.side_effect = subprocess.CalledProcessError(1, ["docker", "compose"])
        with self.assertRaises(subprocess.CalledProcessError):
            launcher.start()
        self.spawn.assert_not_called()
        self.assertEqual(self.run.call_count, 1)

    def test_second_spawn_failure_stops_first_process(self):
        server = MagicMock(pid=101)
        self.spawn.side_effect = [server, OSError("cannot start frontend")]
        with self.assertRaises(OSError):
            launcher.start()
        self.kill.assert_called_once_with(101, signal.SIGTERM)
        server.wait.assert_called_once_with(timeout=10)

    def test_interrupt_stops_children_and_escalates_stuck_process(self):
        server = MagicMock(pid=101)
        web = MagicMock(pid=102)
        server.poll.return_value = web.poll.return_value = None
        server.wait.side_effect = [subprocess.TimeoutExpired("server", 10), 0]
        self.spawn.side_effect = [server, web]
        with patch.object(launcher.time, "sleep", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                launcher.start()
        self.kill.assert_any_call(101, signal.SIGKILL)
        self.kill.assert_any_call(102, signal.SIGTERM)
        web.wait.assert_called_once_with(timeout=10)

    def test_missing_prerequisite_does_not_change_environment(self):
        self.tools.return_value = None
        with self.assertRaisesRegex(ValueError, "Missing docker"):
            launcher.start()
        self.setup.assert_not_called()
        self.run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
