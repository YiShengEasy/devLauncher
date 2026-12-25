ARG DEBIAN_IMAGE=debian:trixie-slim
FROM ${DEBIAN_IMAGE}
ARG DEBIAN_MIRROR
RUN if [ -n "$DEBIAN_MIRROR" ]; then \
    sed -i "s|http://deb.debian.org/|$DEBIAN_MIRROR/|g" /etc/apt/sources.list.d/debian.sources; \
    fi
RUN --mount=type=secret,id=apt_ca,mode=0444 \
    if [ -s /run/secrets/apt_ca ]; then echo 'Acquire::https::CAInfo "/run/secrets/apt_ca";' > /etc/apt/apt.conf.d/99dl-ca; fi \
 && apt-get update \
 && apt-get install -y --no-install-recommends coturn nftables python3 ca-certificates \
 && rm -rf /var/lib/apt/lists/* /etc/apt/apt.conf.d/99dl-ca
COPY supervisor.py /usr/local/bin/
ENTRYPOINT ["python3","-u","/usr/local/bin/supervisor.py"]
