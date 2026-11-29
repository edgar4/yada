FROM debian:bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends xvfb x11-utils xdotool imagemagick openbox \
    firefox-esr x11vnc novnc websockify fonts-dejavu-core ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /usr/lib/firefox-esr/distribution \
  && echo '{"policies":{"DisableTelemetry":true,"DisableFirefoxStudies":true,"DontCheckDefaultBrowser":true,"OverrideFirstRunPage":"","OverridePostUpdatePage":"","UserMessaging":{"SkipOnboarding":true}}}' \
    > /usr/lib/firefox-esr/distribution/policies.json \
  && useradd --create-home agent
COPY start.sh /usr/local/bin/start-desktop
USER agent
WORKDIR /home/agent
ENV DISPLAY=:1 WIDTH=1280 HEIGHT=800 START_URL=about:blank
EXPOSE 6080
CMD ["start-desktop"]
