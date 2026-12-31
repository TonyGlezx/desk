FROM docker.io/library/debian:latest
RUN apt-get update \
    && apt-get install -y --no-install-recommends sudo \
    && printf 'root ALL=(ALL) NOPASSWD: ALL\n' > /etc/sudoers.d/desk-bot \
    && chmod 440 /etc/sudoers.d/desk-bot \
    && rm -rf /var/lib/apt/lists/*
CMD ["sleep", "infinity"]
