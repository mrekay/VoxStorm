// VoxStorm — really ending an agent's command on an SSH host (Durdur, or a timeout).
// Closing the channel leaves the process running, and sshd refuses the SSH "signal" request on many
// servers. So a second command on the same connection finds it: every command is a child of the same
// sshd process, in the order they were started; the i-th of n running ones and all its descendants are
// killed. When the numbers don't match (one ended meanwhile) nothing is killed and it is tried again.
const { shq } = require('./sshlog');

const AWK = `{ p = $1; pp[p] = $2; a[p] = $3; o[++c] = p }
END {
  x = me;
  while (x != "" && x > 1 && a[x] !~ /sshd|dropbear/) { mine[x] = 1; x = pp[x] }
  if (x == "" || x <= 1) exit 9;
  for (j = 1; j <= c; j++) { p = o[j]; if (pp[p] == x && !(p in mine) && a[p] !~ /sftp/) s[++k] = p + 0 }
  if (k != n) exit 9;
  for (j = 2; j <= k; j++) { v = s[j]; for (m = j - 1; m > 0 && s[m] > v; m--) s[m + 1] = s[m]; s[m + 1] = v }
  d[s[i]] = 1;
  do { more = 0; for (j = 1; j <= c; j++) { p = o[j]; if ((pp[p] in d) && !(p in d)) { d[p] = 1; more = 1 } } } while (more);
  for (p in d) printf "%s ", p;
}`;
const script = (i, n) => `l=$( (ps -eo pid= -o ppid= -o args= 2>/dev/null || ps -o pid,ppid,args) | awk -v me=$$ -v i=${i} -v n=${n} ${shq(AWK)}) || exit 9; kill -KILL $l`;

/* exec: SSH.agentExec; prefix / stdin: how the command was given root ("sudo -n -- ", or "sudo -S …" with the password)
   -> kill(order) for agentExec; order() -> { i, n }: this command's place among the running ones, null when it ended */
module.exports = (exec, hostId, prefix = '', stdin) => async order => {
  for (let k = 0; k < 4; k++) {
    const o = order(); if (!o) return;
    const r = await exec(hostId, `${prefix}sh -c ${shq(script(o.i, o.n))}`, { stdin, timeout: 8000, aux: true }).catch(() => null);
    if (!r || r.code !== 9) return;
    await new Promise(res => setTimeout(res, 300));
  }
};
