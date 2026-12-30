# Host access

A whole-computer grant lets an owner-authorized chat list, read, search, write,
edit, and run commands anywhere the daemon account can reach. The node serves
these requests directly, including on an empty project registry. Existing
folder grants use their existing approval and target rules.

Use the node’s reported shell and home directory. On macOS and Linux, the node
captures the login environment from Bash, Zsh, or the system shell. Commands
start in separate noninteractive processes with that cached environment. The
cache refreshes after an hour or an exit code of 127. Closing a connection leaves
a launched command running. Reconnect and use its run ID to follow or stop it.

Direct writes and edits record the prior file content and permissions for seven
days. An owner may preview and explicitly restore a change if the current
file still matches the recorded result. Command and hook side effects are
outside file restore. If a reply is lost, look up the saved operation ID.
An unknown outcome requires inspecting the file or checking the run record.

Edits support UTF-8 files up to 2 MiB. Writes also have to fit in a single
256 KiB channel record after JSON escaping and request metadata. Use an edit
or an approved command for larger changes. Reads and search results are
paged. Search follows ignore rules in Git work trees by default.

The welcome advertises all host methods with the node OS, shell, and home.
A Windows node needs the Windows process supervisor before it can advertise
whole-computer access.
