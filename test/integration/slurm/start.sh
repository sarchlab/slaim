# Runs one of the two hosts of slurm.conf, by the container's host name.
set -eu
runuser -u munge -- munged
if [ "$(hostname)" = head ]; then
  slurmctld
  /usr/sbin/sshd
fi
# In the foreground, so that the container lives as long as it does.
exec slurmd -D
