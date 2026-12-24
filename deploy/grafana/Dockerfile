FROM grafana/grafana:13.4.1
COPY deploy/grafana/postgres.yaml /etc/grafana/provisioning/datasources/
COPY deploy/grafana/dashboards.yaml /etc/grafana/provisioning/dashboards/
COPY deploy/grafana/social-harness.json /etc/grafana/dashboards/
ENV GF_DASHBOARDS_DEFAULT_HOME_DASHBOARD_PATH=/etc/grafana/dashboards/social-harness.json
