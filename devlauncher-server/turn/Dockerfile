FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends coturn nftables python3 ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY supervisor.py /usr/local/bin/
ENTRYPOINT ["python3","-u","/usr/local/bin/supervisor.py"]
