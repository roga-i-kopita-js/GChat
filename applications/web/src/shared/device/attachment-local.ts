/** Local media controls stay with the adapter that owns the preview element. */
export function localMediaControls(media: HTMLMediaElement, host: HTMLElement): () => void {
  const controls = document.createElement('div');
  const play = document.createElement('button');
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  const position = document.createElement('input');
  const time = document.createElement('output');
  const error = document.createElement('span');
  const format = (value: number): string =>
    `${Math.floor(value / 60)}:${Math.floor(value % 60)
      .toString()
      .padStart(2, '0')}`;

  controls.className = 'attachment-local-controls';
  play.type = 'button';
  play.className = 'attachment-local-play';
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('aria-hidden', 'true');
  icon.append(path);
  play.append(icon);
  position.type = 'range';
  position.min = '0';
  position.step = '0.1';
  position.setAttribute('aria-label', 'Позиция предпросмотра');
  time.setAttribute('aria-live', 'off');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const update = (): void => {
    const duration = Number.isFinite(media.duration) ? media.duration : 0;

    play.setAttribute(
      'aria-label',
      media.paused ? 'Воспроизвести предпросмотр' : 'Приостановить предпросмотр',
    );
    play.title = media.paused ? 'Воспроизвести' : 'Пауза';
    path.setAttribute('d', media.paused ? 'M8 5v14l11-7z' : 'M7 5h3v14H7zM14 5h3v14h-3z');
    path.setAttribute('fill', 'currentColor');
    position.max = String(duration || 1);
    position.value = String(media.currentTime);
    position.disabled = !duration;
    position.setAttribute('aria-valuetext', `${format(media.currentTime)} из ${format(duration)}`);
    time.textContent = format(media.currentTime || duration);
  };

  play.onclick = (): void => {
    error.hidden = true;

    if (!media.paused) {
      media.pause();

      return;
    }

    void (async () => {
      try {
        await media.play();
      } catch {
        error.textContent = 'Не удалось включить предпросмотр. Нажмите Play ещё раз.';
        error.hidden = false;
      }
    })();
  };
  position.oninput = (): void => {
    media.currentTime = Number(position.value);
  };
  const events = ['play', 'pause', 'ended', 'timeupdate', 'durationchange', 'loadedmetadata'];

  for (const event of events) {
    media.addEventListener(event, update);
  }

  controls.append(play, position, time, error);
  host.append(controls);
  update();

  return () => {
    for (const event of events) {
      media.removeEventListener(event, update);
    }

    play.onclick = null;
    position.oninput = null;
    controls.remove();
  };
}
