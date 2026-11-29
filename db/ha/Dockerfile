FROM postgres:17
RUN apt-get update && apt-get install -y --no-install-recommends python3-venv curl \
    && python3 -m venv /opt/patroni \
    && /opt/patroni/bin/pip install --no-cache-dir 'patroni[psycopg3,etcd3]==4.1.5' \
    && rm -rf /var/lib/apt/lists/*
ENV PATH="/opt/patroni/bin:${PATH}"
COPY db/ha/patroni.yaml /etc/patroni.yaml
COPY db/ha/post-init.sh /usr/local/bin/tracker-post-init
COPY db/init.sql /opt/tracker/init.sql
COPY db/ha/track-table-requests.sql /opt/tracker/track-table-requests.sql
RUN sed -i 's/\r$//' /usr/local/bin/tracker-post-init && chmod +x /usr/local/bin/tracker-post-init
ENTRYPOINT ["/bin/bash", "-ec", "chown postgres:postgres /var/lib/postgresql/data; chmod 700 /var/lib/postgresql/data; exec gosu postgres patroni /etc/patroni.yaml"]
