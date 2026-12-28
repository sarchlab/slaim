# A Slurm cluster small enough for a test: the login node, the controller and a
# compute node in one container. A second container of this image can be a
# compute node of the first (see start.sh): the key with which the daemons know
# each other is made when munge is installed, so it is in the image.
FROM debian:trixie-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends slurm-wlm munge openssh-server acl curl ca-certificates procps \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /run/sshd /run/munge /var/spool/slurmctld /var/spool/slurmd \
 && chown munge:munge /run/munge \
 && useradd -m alice && useradd -m bob && useradd -m gate
# As on many clusters, anybody may look into the homes: what slaim puts there must be private by itself.
RUN chmod 755 /home/alice /home/bob
# The tests offer wrong keys on purpose, for which sshd would shut their address out for a while.
RUN echo "PerSourcePenalties no" > /etc/ssh/sshd_config.d/tests.conf
COPY slurm.conf cgroup.conf /etc/slurm/
COPY start.sh /
EXPOSE 22
CMD ["sh", "/start.sh"]
