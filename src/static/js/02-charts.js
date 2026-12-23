  // Axis labels in the app's own face (--font-sans: DM Sans), a size under
  // the text around the chart.
  function chartFont() {
    const family = getComputedStyle(document.documentElement).getPropertyValue('--font-sans').trim() || 'sans-serif';
    return `${(window.matchMedia('(max-width: 860px)').matches ? 11 : 11.5) * textScale()}px ${family}`;
  }

  // Room for the axis labels, grown with the text size so they never clip.
  function chartPad() {
    const scale = textScale();
    const pad = window.matchMedia('(max-width: 860px)').matches
      ? { top: 8, right: 8, bottom: 22, left: 44 }
      : { top: 12, right: 12, bottom: 26, left: 52 };
    return { ...pad, bottom: Math.round(pad.bottom * scale), left: Math.round(pad.left * scale) };
  }

  function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  function chartColors() {
    const dark = document.documentElement.classList.contains('dark');
    return {
      value: cssVar('--primary') || '#4f46e5',
      invested: cssVar('--success') || '#10b981',
      open: cssVar('--warning') || '#f59e0b',
      grid: cssVar('--border') || (dark ? 'rgba(255,255,255,0.08)' : '#e4e4e7'),
      text: cssVar('--muted-foreground') || '#71717a',
      fill: dark ? 'rgba(99, 102, 241, 0.16)' : 'rgba(79, 70, 229, 0.10)',
      fillTop: dark ? 'rgba(99, 102, 241, 0.30)' : 'rgba(79, 70, 229, 0.18)',
      fillBottom: dark ? 'rgba(99, 102, 241, 0)' : 'rgba(79, 70, 229, 0)',
    };
  }

  // Colours, type and margins follow the theme, the text size and the width
  // of the screen. Read once, and again after one of those changed
  // (applyThemeToChart).
  let chartStyleMemo = null;

  function chartStyles() {
    chartStyleMemo ||= { colors: chartColors(), card: cssVar('--card') || '#fff', error: cssVar('--error'), font: chartFont(), pad: chartPad() };
    return chartStyleMemo;
  }

  // Monotone cubic (Fritsch–Carlson) through the points: smooth, but never
  // overshoots a local high or low. Dense series are already smooth enough.
  function smoothTangents(pts) {
    const n = pts.length;
    if (n < 3 || n > 400) return null;
    const slopes = [];
    for (let i = 0; i < n - 1; i++) {
      const dx = pts[i + 1].x - pts[i].x || 1e-6;
      slopes.push((pts[i + 1].y - pts[i].y) / dx);
    }
    const tangents = [slopes[0]];
    for (let i = 1; i < n - 1; i++) {
      tangents.push(slopes[i - 1] * slopes[i] <= 0 ? 0 : (slopes[i - 1] + slopes[i]) / 2);
    }
    tangents.push(slopes[n - 2]);
    for (let i = 0; i < n - 1; i++) {
      if (slopes[i] === 0) { tangents[i] = 0; tangents[i + 1] = 0; continue; }
      const a = tangents[i] / slopes[i];
      const b = tangents[i + 1] / slopes[i];
      const h = a * a + b * b;
      if (h > 9) {
        const t = 3 / Math.sqrt(h);
        tangents[i] = t * a * slopes[i];
        tangents[i + 1] = t * b * slopes[i];
      }
    }
    return tangents;
  }

  function traceSmoothLine(ctx, pts) {
    if (!pts.length) return;
    ctx.moveTo(pts[0].x, pts[0].y);
    const tangents = smoothTangents(pts);
    if (!tangents) {
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
      return;
    }
    for (let i = 0; i < pts.length - 1; i++) {
      const dx = (pts[i + 1].x - pts[i].x) / 3;
      ctx.bezierCurveTo(
        pts[i].x + dx, pts[i].y + tangents[i] * dx,
        pts[i + 1].x - dx, pts[i + 1].y - tangents[i + 1] * dx,
        pts[i + 1].x, pts[i + 1].y,
      );
    }
  }

  function tracePolyline(ctx, pts) {
    pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
  }

  function fillArea(ctx, pts, baseY, top, colors) {
    if (!pts.length) return;
    ctx.beginPath();
    traceSmoothLine(ctx, pts);
    ctx.lineTo(pts[pts.length - 1].x, baseY);
    ctx.lineTo(pts[0].x, baseY);
    ctx.closePath();
    const gradient = ctx.createLinearGradient(0, top, 0, baseY);
    gradient.addColorStop(0, colors.fillTop);
    gradient.addColorStop(1, colors.fillBottom);
    ctx.fillStyle = gradient;
    ctx.fill();
  }

  // When a chart shows something else, the old picture fades out and the new
  // one is drawn from left to right. Nothing moves up or down: a line that
  // slides from one scale to another would tell of a rise or fall that never
  // was. One period earlier or later slides along with time instead.
  const DRAW_MS = 420;
  const SLIDE_MS = 240;
  const SLIDE_PX = 36;

  // slide: -1 for back in time, 1 for forward.
  function startChartReveal(chart, slide = 0) {
    if (!chart.ctx || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    chart.reveal = { start: performance.now(), slide, old: chart.frame ? copyCanvas(chart.canvas) : null, next: null };
    chart.drawn = null;
    nextChartFrame(chart);
  }

  function copyCanvas(canvas) {
    const copy = document.createElement('canvas');
    copy.width = canvas.width;
    copy.height = canvas.height;
    if (canvas.width && canvas.height) copy.getContext('2d').drawImage(canvas, 0, 0);
    return copy;
  }

  // One pending frame per chart, however often it is asked to draw.
  function nextChartFrame(chart) {
    if (chart.frameRequest) return;
    chart.frameRequest = requestAnimationFrame(() => {
      chart.frameRequest = 0;
      chart.draw();
    });
  }

  // What both charts share: a canvas for the lines, and a clear one on top
  // for the selection and the hover marks. Moving a finger over the chart
  // redraws a line and a few dots; the chart itself is only drawn again when
  // what it shows, its size or its colours change.
  const chartBase = {
    canvas: null,
    ctx: null,
    marks: null,
    wrap: null,
    tooltip: null,
    hoverIndex: null,
    reveal: null,
    frameRequest: 0,
    width: 0,
    height: 0,
    drawn: null,
    frame: null,
    marked: false,
    markedFor: null,
    pad: { top: 12, right: 12, bottom: 26, left: 52 },

    attach(canvasId, wrapId, tooltipId) {
      if (this.ctx) return false;
      this.canvas = $(canvasId);
      this.wrap = $(wrapId);
      this.tooltip = $(tooltipId);
      if (!this.canvas || !this.wrap) return false;
      this.ctx = this.canvas.getContext('2d');
      const marks = document.createElement('canvas');
      marks.className = 'chart-marks';
      marks.setAttribute('aria-hidden', 'true');
      this.canvas.after(marks);
      this.marks = marks.getContext('2d');
      new ResizeObserver(() => {
        this.width = this.wrap.clientWidth;
        this.height = this.wrap.clientHeight;
        this.draw();
      }).observe(this.wrap);
      return true;
    },

    // Pointer moves come faster than frames; only the last one of a frame counts.
    perFrame(handler) {
      let last = null;
      let frame = 0;
      const run = () => {
        if (frame) cancelAnimationFrame(frame);
        frame = 0;
        const args = last;
        last = null;
        if (args) handler(...args);
      };
      const move = (...args) => {
        last = args;
        if (!frame) frame = requestAnimationFrame(() => { frame = 0; run(); });
      };
      move.flush = run;
      return move;
    },

    padMemo: { key: [], pad: null },

    // Room on the left for the widest number on the scale: "€100.8k".
    padFor(slice) {
      const { pad, font } = chartStyles();
      if (!slice?.dates?.length) return pad;
      const key = [slice, pad, font, state.hideAmounts, state.chartAutoScale];
      if (this.padMemo.pad && key.every((value, i) => value === this.padMemo.key[i])) return this.padMemo.pad;
      const { min, max } = this.yRange(slice);
      const ticks = this.niceTicks(min, max);
      const step = ticks.length > 1 ? ticks[1] - ticks[0] : (max - min) / 4;
      this.ctx.font = font;
      const widest = Math.max(0, ...ticks.map((tick) => this.ctx.measureText(this.axisText(tick, step)).width));
      this.padMemo = { key, pad: { ...pad, left: Math.max(pad.left, Math.ceil(widest) + 11) } };
      return this.padMemo.pad;
    },

    layout() {
      const { width, height } = this;
      this.pad = this.padFor(this.visibleSlice());
      const { pad } = this;
      return {
        width, height,
        plotW: Math.max(1, width - pad.left - pad.right),
        plotH: Math.max(1, height - pad.top - pad.bottom),
      };
    },

    // Clears a layer; it is only resized when the chart is another size, which
    // costs as much as drawing it.
    clear(ctx) {
      const dpr = window.devicePixelRatio || 1;
      const width = Math.round(this.width * dpr);
      const height = Math.round(this.height * dpr);
      if (ctx.canvas.width !== width || ctx.canvas.height !== height) {
        ctx.canvas.width = width;
        ctx.canvas.height = height;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, this.width, this.height);
    },

    xOf(i, dates, plotW) {
      return xOfTime(dates[i], dates, this.pad.left, plotW);
    },

    yOf(v, range, plotH) {
      const t = (v - range.min) / (range.max - range.min || 1);
      return this.pad.top + plotH - t * plotH;
    },

    niceTicks(min, max, count = 4) {
      const span = max - min || 1;
      const raw = span / count;
      const mag = 10 ** Math.floor(Math.log10(raw));
      const norm = raw / mag;
      const step = (norm >= 7.5 ? 10 : norm >= 3.5 ? 5 : norm >= 1.5 ? 2 : 1) * mag;
      const start = Math.ceil(min / step) * step;
      const ticks = [];
      for (let v = start; v <= max + step * 0.01; v += step) ticks.push(v);
      return ticks;
    },

    // x is measured from the chart's left edge (event.offsetX).
    indexAt(x) {
      const slice = this.visibleSlice();
      if (!slice?.dates.length) return null;
      const { plotW } = this.layout();
      return indexFromTimeX(x, slice.dates, this.pad.left, plotW);
    },

    points(series, { dates }, range, plotW, plotH) {
      const pts = [];
      const { left } = this.pad;
      const t0 = parseDayMs(dates[0]);
      const span = parseDayMs(dates[dates.length - 1]) - t0;
      for (let i = 0; i < dates.length; i++) {
        if (series[i] == null) continue;
        pts.push({ x: span ? left + ((parseDayMs(dates[i]) - t0) / span) * plotW : left, y: this.yOf(series[i], range, plotH) });
      }
      return pts;
    },

    axisText(value, step) {
      return formatAxisEur(value, step);
    },

    drawAxes(slice, range, plotW, plotH) {
      const { ctx, pad } = this;
      const { colors, font } = chartStyles();
      ctx.strokeStyle = colors.grid;
      ctx.lineWidth = 1;
      ctx.fillStyle = colors.text;
      ctx.font = font;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      const yTicks = this.niceTicks(range.min, range.max);
      const yTickStep = yTicks.length > 1 ? yTicks[1] - yTicks[0] : (range.max - range.min) / 4;
      ctx.beginPath();
      for (const tick of yTicks) {
        const y = this.yOf(tick, range, plotH);
        ctx.moveTo(pad.left, y);
        ctx.lineTo(pad.left + plotW, y);
        ctx.fillText(this.axisText(tick, yTickStep), pad.left - 8, y);
      }
      ctx.stroke();

      ctx.textBaseline = 'top';
      const xTicks = axisTickDates(slice.dates);
      const seen = new Set();
      for (const date of xTicks) {
        const label = formatAxisDate(date, slice.dates);
        if (seen.has(label) && date !== xTicks[0] && date !== xTicks[xTicks.length - 1]) continue;
        seen.add(label);
        const isLast = date === xTicks[xTicks.length - 1] && xTicks.length > 1;
        ctx.textAlign = isLast ? 'right' : 'center';
        ctx.fillText(label, isLast ? pad.left + plotW : xOfTime(date, slice.dates, pad.left, plotW), pad.top + plotH + 8);
      }
    },

    draw() {
      if (!this.ctx) this.init();
      if (!this.ctx) return;
      // Hidden, or not laid out yet: the size observer draws it, still before
      // the frame it first shows in.
      if (!this.width) return;
      const slice = this.visibleSlice();
      if (!slice?.dates?.length) {
        this.clear(this.ctx);
        this.clearMarks();
        this.reveal = null;
        this.frame = null;
        this.drawn = null;
        this.markedFor = null;
        this.onEmpty?.();
        return;
      }
      const now = [slice, chartStyles(), this.width, this.height, window.devicePixelRatio, state.hideAmounts, state.chartAutoScale];
      if (!this.drawn || now.some((value, i) => value !== this.drawn[i])) {
        this.drawLines(slice);
        this.drawn = now;
        if (this.reveal) this.reveal.next = copyCanvas(this.canvas);
      }
      this.drawMarks();
      this.playReveal();
    },

    // The two pictures over each other, as far as the change is by now.
    playReveal() {
      const { reveal, ctx, pad, canvas } = this;
      if (!reveal?.next) return;
      const t = Math.min(1, (performance.now() - reveal.start) / (reveal.slide ? SLIDE_MS : DRAW_MS));
      const eased = 1 - (1 - t) ** 3;
      const dpr = window.devicePixelRatio || 1;
      const { plotW, plotH } = this.layout();
      const left = Math.round((pad.left - 4) * dpr);
      const bottom = Math.round((pad.top + plotH + 4) * dpr);
      const wide = canvas.width - left;
      const part = (from, x, y, w, h, alpha, dx = 0) => {
        if (!from || w < 1 || h < 1 || alpha <= 0) return;
        ctx.globalAlpha = alpha;
        ctx.drawImage(from, x, y, w, h, x + dx, y, w, h);
      };
      // The scale and the dates change places, wherever the lines go.
      const labels = (from, alpha) => {
        part(from, 0, 0, left, canvas.height, alpha);
        part(from, left, bottom, wide, canvas.height - bottom, alpha);
      };
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (t >= 1) {
        part(reveal.next, 0, 0, canvas.width, canvas.height, 1);
        this.reveal = null;
      } else {
        // The old one is out of the way before the new one is far.
        const gone = Math.max(0, 1 - t * 4);
        labels(reveal.old, gone);
        labels(reveal.next, Math.min(1, Math.max(0, (t - 0.2) * 2.5)));
        ctx.beginPath();
        ctx.rect(left, 0, wide, bottom);
        ctx.clip();
        if (reveal.slide) {
          const dx = reveal.slide * SLIDE_PX * dpr;
          part(reveal.old, left, 0, wide, bottom, gone, -dx * eased);
          part(reveal.next, left, 0, wide, bottom, eased, dx * (1 - eased));
        } else {
          part(reveal.old, left, 0, wide, bottom, gone);
          part(reveal.next, left, 0, Math.round(4 * dpr + (plotW * dpr + pad.right * dpr) * (reveal.old ? 1 - (1 - Math.max(0, (t - 0.12) / 0.88)) ** 3 : eased)), bottom, 1);
        }
        nextChartFrame(this);
      }
      ctx.restore();
      // What is marked on the line comes once the line is there.
      const shown = t < 1 ? Math.max(0, (eased - 0.8) * 5) : 1;
      this.marks.canvas.style.opacity = shown;
      this.onReveal?.(shown);
    },

    drawMarks() {
      if (!this.frame) return;
      const now = [this.frame, state.selectedHistoryDate, this.hoverIndex];
      if (this.markedFor && now.every((value, i) => value === this.markedFor[i])) return;
      this.markedFor = now;
      this.clearMarks();
      this.mark();
    },

    // An empty layer is left alone: it takes memory the size of the chart.
    clearMarks() {
      if (this.marked) this.clear(this.marks);
      this.marked = false;
    },

    startMark() {
      if (!this.marked) {
        this.marked = true;
        this.clear(this.marks);
      }
      return this.marks;
    },

    markY(series, i) {
      return this.yOf(series[i], this.frame.range, this.frame.plotH);
    },

    markDot(x, y, color, r = 3.4) {
      if (y == null) return;
      const ctx = this.startMark();
      ctx.beginPath();
      ctx.fillStyle = color;
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = chartStyles().card;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    },

    markLine(x, color, { dash, alpha = 1, width = 1.5 }) {
      const ctx = this.startMark();
      const { plotH } = this.frame;
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.setLineDash(dash);
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.beginPath();
      ctx.moveTo(x, this.pad.top);
      ctx.lineTo(x, this.pad.top + plotH);
      ctx.stroke();
      ctx.restore();
    },

    placeTooltip(e) {
      const wrapRect = this.wrap.getBoundingClientRect();
      const x = e.clientX - wrapRect.left;
      const y = e.clientY - wrapRect.top;
      const tipW = this.tooltip.offsetWidth;
      const tipH = this.tooltip.offsetHeight;
      this.tooltip.style.left = `${Math.min(wrapRect.width - tipW - 8, Math.max(8, x + 14))}px`;
      this.tooltip.style.top = `${Math.min(wrapRect.height - tipH - 8, Math.max(8, y - tipH - 12))}px`;
    },

    onPointer(e) {
      const idx = this.indexAt(e.offsetX);
      if (idx == null) return;
      const moved = idx !== this.hoverIndex;
      this.hoverIndex = idx;
      if (moved) this.drawMarks();
      this.showTooltip(idx, e);
    },

    clearHover() {
      this.hoverIndex = null;
      this.tooltip.hidden = true;
      this.drawMarks();
    },

    // One day against the close before it, the dashed line: what is above it
    // is green, what is under it red. A ring marks where the day began, a dot
    // where it is now.
    drawDay(slice, pts, range, plotW, plotH) {
      const { ctx, pad } = this;
      const { colors, error, card } = chartStyles();
      const y = this.yOf(slice.previous, range, plotH);
      const right = pad.left + plotW;
      const halves = [[colors.invested, 0, y], [error, y, this.height]];
      for (const [color, top, bottom] of halves) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, top, this.width, bottom - top);
        ctx.clip();
        ctx.fillStyle = color;
        ctx.globalAlpha = 0.14;
        ctx.beginPath();
        traceSmoothLine(ctx, pts);
        ctx.lineTo(pts[pts.length - 1].x, y);
        ctx.lineTo(pts[0].x, y);
        ctx.fill();
        ctx.globalAlpha = 1;
        ctx.strokeStyle = color;
        ctx.lineWidth = 2.1;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.beginPath();
        traceSmoothLine(ctx, pts);
        ctx.stroke();
        ctx.restore();
      }
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = colors.text;
      ctx.globalAlpha = 0.8;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(right, y);
      ctx.stroke();
      ctx.restore();
      ctx.beginPath();
      ctx.arc(pts[0].x, pts[0].y, 3.6, 0, Math.PI * 2);
      ctx.fillStyle = card;
      ctx.fill();
      ctx.strokeStyle = dayColor(slice, slice.values[0]);
      ctx.lineWidth = 2;
      ctx.stroke();
      const now = pts[pts.length - 1];
      ctx.beginPath();
      ctx.arc(now.x, now.y, 4, 0, Math.PI * 2);
      ctx.fillStyle = dayColor(slice, slice.values.findLast((v) => v != null));
      ctx.fill();
    },
  };

  const valuationChart = {
    ...chartBase,
    scrubbing: false,

    placeLiveDot(point, color = '') {
      const dot = $('chart-live-dot');
      if (!dot) return;
      dot.hidden = !point;
      if (!point) return;
      dot.style.color = color;
      dot.style.transform = `translate(${point.x}px, ${point.y}px)`;
    },

    onReveal(shown) {
      const dot = $('chart-live-dot');
      if (dot) dot.style.opacity = shown;
    },

    onEmpty() {
      this.placeLiveDot(null);
    },

    init() {
      if (!this.attach('valuation-canvas', 'chart-canvas-wrap', 'chart-tooltip')) return;

      // Touch scrubs the selection (the header above shows the values), while a
      // mouse keeps the hover tooltip and selects on click or drag.
      const selectAt = (x) => {
        const idx = this.indexAt(x);
        if (this.visibleSlice()?.day) return this.showMoment(idx);
        const date = idx != null ? this.visibleSlice()?.dates[idx] : null;
        if (date) selectGraphDate(date);
      };
      const scrub = this.perFrame(selectAt);
      const hover = this.perFrame((e) => this.onPointer(e));
      // A quick sideways flick pages the period (left for later, right for
      // earlier); a slower drag scrubs.
      let flick = null;
      this.canvas.addEventListener('pointerdown', (e) => {
        flick = e.pointerType === 'mouse' ? null : { x: e.clientX, y: e.clientY, t: performance.now() };
        this.scrubbing = true;
        this.canvas.setPointerCapture?.(e.pointerId);
        if (e.pointerType !== 'mouse') this.tooltip.hidden = true;
        selectAt(e.offsetX);
      });
      this.canvas.addEventListener('pointermove', (e) => {
        if (this.scrubbing) scrub(e.offsetX);
        if (e.pointerType === 'mouse') hover(e);
      });
      const endScrub = (e) => {
        if (!this.scrubbing) return;
        scrub.flush();
        this.scrubbing = false;
        if (state.dayMoment) {
          state.dayMoment = null;
          renderGraphHeader();
        }
        if (e.pointerType !== 'mouse') {
          this.hoverIndex = null;
          this.drawMarks();
        }
        const start = flick;
        flick = null;
        if (start && e.type === 'pointerup') {
          const dx = e.clientX - start.x;
          const dy = e.clientY - start.y;
          const win = graphWindow();
          if (performance.now() - start.t < 320 && Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.5
            && win.shiftable && (dx < 0 ? win.canNext : win.canPrev)) {
            shiftGraphPeriod(dx < 0 ? 1 : -1);
            return;
          }
        }
        showPositions(true);
      };
      this.canvas.addEventListener('pointerup', endScrub);
      this.canvas.addEventListener('pointercancel', endScrub);
      this.canvas.addEventListener('pointerleave', (e) => {
        if (e.pointerType !== 'mouse') return;
        hover.flush();
        this.clearHover();
      });
    },

    // Under the finger on a day: the header shows that moment.
    showMoment(idx) {
      const slice = this.visibleSlice();
      if (idx == null || slice.values[idx] == null) return;
      this.hoverIndex = idx;
      this.drawMarks();
      state.dayMoment = { time: slice.dates[idx], value: slice.values[idx], previous: slice.previous };
      renderGraphHeader();
    },

    // The days in the window, kept until the window or the data changes.
    sliceMemo: { win: null, day: null, slice: null },

    visibleSlice() {
      const data = state.latestPortfolioHistoryData;
      if (!data?.dates?.length) return null;
      const win = graphWindow();
      const day = dayChart(win);
      if (this.sliceMemo.win === win && this.sliceMemo.day === day) return this.sliceMemo.slice;
      if (day) {
        const slice = daySlice(day);
        this.sliceMemo = { win, day, slice };
        return slice;
      }
      // Until the day is here, the chart keeps what it shows.
      if (dayChartPending(win)) return this.sliceMemo.slice;
      const { startIdx, endIdx } = win;
      const slice = {
        dates: data.dates.slice(startIdx, endIdx + 1),
        values: data.values.slice(startIdx, endIdx + 1),
        invested: data.invested.slice(startIdx, endIdx + 1),
        openCost: (data.open_cost || []).slice(startIdx, endIdx + 1),
      };
      this.sliceMemo = { win, day, slice };
      return slice;
    },

    yRange(slice) {
      let dataMin = Infinity;
      let dataMax = -Infinity;
      for (const series of [slice.values, slice.invested, slice.openCost]) {
        for (const value of series) {
          if (value == null) continue;
          if (value < dataMin) dataMin = value;
          if (value > dataMax) dataMax = value;
        }
      }
      if (slice.previous > 0) {
        dataMin = Math.min(dataMin, slice.previous);
        dataMax = Math.max(dataMax, slice.previous);
      }
      if (dataMin > dataMax) return { min: 0, max: 1 };
      if (state.chartAutoScale) {
        const span = dataMax - dataMin || Math.abs(dataMax) || 1;
        return { min: dataMin - span * 0.08, max: dataMax + span * 0.08 };
      }
      return { min: 0, max: dataMax > 0 ? dataMax * 1.08 : 1 };
    },

    showTooltip(idx, e) {
      const slice = this.visibleSlice();
      if (!slice) return;
      if (slice.day) {
        if (slice.values[idx] == null) return;
        setHtml(this.tooltip, dayTooltipHtml(slice, idx, 'Portfolio value', formatEur));
        this.tooltip.hidden = false;
        this.placeTooltip(e);
        return;
      }
      const row = (kind, label, value) => `
        <div class="chart-tooltip-row">
          <i class="legend-swatch ${kind}"></i>
          <span>${label}</span>
          <strong>${formatEur(value)}</strong>
        </div>`;
      setHtml(this.tooltip, `
        <div class="chart-tooltip-date">${formatDay(slice.dates[idx])}</div>
        ${row('value', 'Portfolio value', slice.values[idx] ?? 0)}
        ${row('invested', 'Net invested', slice.invested[idx] ?? 0)}
        ${row('open', 'Open positions', slice.openCost[idx] ?? 0)}`);
      this.tooltip.hidden = false;
      this.placeTooltip(e);
    },

    drawLines(slice) {
      const { plotW, plotH } = this.layout();
      const { ctx, pad } = this;
      this.clear(ctx);
      const range = this.yRange(slice);
      const { colors } = chartStyles();
      this.drawAxes(slice, range, plotW, plotH);

      const valuePts = this.points(slice.values, slice, range, plotW, plotH);
      this.frame = { slice, range, plotW, plotH };
      this.placeLiveDot(
        state.chartRangeOffset === 0 ? valuePts[valuePts.length - 1] : null,
        slice.day ? dayColor(slice, slice.values.findLast((v) => v != null)) : '',
      );
      if (slice.day) return this.drawDay(slice, valuePts, range, plotW, plotH);

      // A day window shows the days before it for context, dimmed.
      const win = graphWindow();
      const dimIdx = win.oneDay && win.baselineIdx > win.startIdx ? win.baselineIdx - win.startIdx : 0;
      const dimX = dimIdx ? valuePts[dimIdx]?.x : null;
      const contextPts = dimX != null ? valuePts.filter((p) => p.x <= dimX + 0.01) : [];
      const livePts = dimX != null ? valuePts.filter((p) => p.x >= dimX - 0.01) : valuePts;

      ctx.save();
      ctx.beginPath();
      ctx.rect(pad.left - 4, pad.top - 4, plotW + 8, plotH + 8);
      ctx.clip();
      fillArea(ctx, livePts, this.yOf(Math.max(0, range.min), range, plotH), pad.top, colors);
      this.drawFlows(slice, plotW, plotH, colors);

      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = colors.invested;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      tracePolyline(ctx, this.points(slice.invested, slice, range, plotW, plotH));
      ctx.stroke();

      ctx.setLineDash([1.5, 3.5]);
      ctx.strokeStyle = colors.open;
      ctx.beginPath();
      tracePolyline(ctx, this.points(slice.openCost, slice, range, plotW, plotH));
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.strokeStyle = colors.value;
      ctx.lineWidth = 2.1;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      if (contextPts.length > 1) {
        const alpha = ctx.globalAlpha;
        ctx.globalAlpha = alpha * 0.32;
        ctx.beginPath();
        traceSmoothLine(ctx, contextPts);
        ctx.stroke();
        ctx.globalAlpha = alpha;
      }
      ctx.beginPath();
      traceSmoothLine(ctx, livePts);
      ctx.stroke();
      ctx.restore();
    },

    // The selected day and the hovered one, on the line as it is drawn.
    mark() {
      const { slice, plotW } = this.frame;
      const { colors } = chartStyles();

      const mi = state.selectedHistoryDate ? slice.dates.indexOf(state.selectedHistoryDate) : -1;
      if (mi >= 0) {
        this.markSelectedFlow(slice.dates[mi]);
        const x = this.xOf(mi, slice.dates, plotW);
        this.markLine(x, colors.value, { dash: [3, 4], width: 1.2 });
        if (slice.values[mi] != null && this.hoverIndex !== mi) {
          this.markDot(x, this.markY(slice.values, mi), colors.value, 3.6);
        }
      }

      const i = this.hoverIndex;
      if (i != null && slice.dates[i]) {
        const x = this.xOf(i, slice.dates, plotW);
        this.markLine(x, colors.text, { dash: [2, 3], alpha: 0.45 });
        if (slice.values[i] != null) this.markDot(x, this.markY(slice.values, i), slice.day ? dayColor(slice, slice.values[i]) : colors.value);
        if (slice.invested[i] != null) this.markDot(x, this.markY(slice.invested, i), colors.invested);
        if (slice.openCost[i] != null) this.markDot(x, this.markY(slice.openCost, i), colors.open);
      }
    },

    // Money added or taken out shows as bars along the bottom of the plot,
    // in the colour of the invested line they move. Days too close to tell
    // apart share a bar.
    flowBars: [],

    drawFlows(slice, plotW, plotH, colors) {
      this.flowBars = [];
      const flows = showsFlows() ? windowFlows() : [];
      if (!flows.length) return;
      const { ctx, pad } = this;
      const buckets = new Map();
      for (const flow of flows) {
        const x = xOfTime(flow.date, slice.dates, pad.left, plotW);
        const key = Math.round(x / 5);
        const bucket = buckets.get(key) || { x, amount: 0, dates: [] };
        bucket.amount += flow.amount;
        bucket.dates.push(flow.date);
        buckets.set(key, bucket);
      }
      const max = Math.max(...[...buckets.values()].map((b) => Math.abs(b.amount)));
      if (!(max > 0)) return;
      const tall = Math.min(22, plotH * 0.16);
      this.flowBars = [...buckets.values()].filter((bucket) => Math.abs(bucket.amount) >= 0.5).map((bucket) => ({
        ...bucket,
        base: pad.top + plotH,
        height: Math.max(3, tall * Math.sqrt(Math.abs(bucket.amount) / max)),
        color: bucket.amount > 0 ? colors.invested : colors.text,
      }));
      for (const bar of this.flowBars) this.drawFlowBar(ctx, bar, 0.55);
    },

    drawFlowBar(ctx, { x, base, height, color }, alpha) {
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.fillStyle = color;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x - 1.5, base - height, 3, height, [1.5, 1.5, 0, 0]);
      else ctx.rect(x - 1.5, base - height, 3, height);
      ctx.fill();
      ctx.restore();
    },

    // The bar of the selected day stands out.
    markSelectedFlow(date) {
      const bar = this.flowBars.find((b) => b.dates.includes(date));
      if (bar) this.drawFlowBar(this.startMark(), bar, 1);
    },
  };

  const lotChart = {
    ...chartBase,

    init() {
      if (!this.attach('lot-canvas', 'lot-chart-wrap', 'lot-tooltip')) return;
      const hover = this.perFrame((e) => this.onPointer(e));
      this.canvas.addEventListener('pointermove', hover);
      this.canvas.addEventListener('pointerleave', () => {
        hover.flush();
        this.clearHover();
      });
    },

    sliceMemo: { data: null, range: null, slice: null },

    // The money in it, or the price of one share: the same purchases on both.
    showsPrice() {
      return state.lotChartView === 'price' && Boolean(state.lotChartData?.price?.dates.length);
    },

    axisText(value, step) {
      if (!this.showsPrice()) return formatAxisEur(value, step);
      return formatPrice(value, positionDay()?.price?.currency || state.lotChartData.price.currency, step < 1 ? 2 : 0);
    },

    visibleSlice() {
      const money = state.lotChartData;
      if (!money?.dates?.length) return null;
      const day = positionDay();
      const data = this.showsPrice() ? day?.price || money.price : day || money;
      if (this.sliceMemo.data === data && this.sliceMemo.range === state.selectedPerfRange) return this.sliceMemo.slice;
      if (day && data.times) {
        const slice = daySlice(data);
        this.sliceMemo = { data, range: state.selectedPerfRange, slice };
        return slice;
      }
      // Until the day is here, the chart keeps what it shows.
      if (positionDayPending()) return this.sliceMemo.slice;
      // All starts at the first purchase, also for the price.
      const bounds = getChartRangeBounds(state.selectedPerfRange === '1D' ? '1W' : state.selectedPerfRange, data.dates);
      const [start, end] = state.selectedPerfRange === 'MAX' ? [money.dates[0], bounds[1]] : bounds;
      const startIdx = Math.max(0, data.dates.findIndex((d) => d >= start));
      const endIdx = Math.max(startIdx, lastIndexWhere(data.dates, (d) => d <= end));
      const slice = {
        dates: data.dates.slice(startIdx, endIdx + 1),
        values: data.values.slice(startIdx, endIdx + 1),
        costs: data.costs ? data.costs.slice(startIdx, endIdx + 1) : null,
        cost: data.cost ?? null,
        mode: data.mode || 'lot',
        buys: data.buys || null,
        orders: data.orders || null,
        currency: data.currency || null,
      };
      this.sliceMemo = { data, range: state.selectedPerfRange, slice };
      return slice;
    },

    yRange(slice) {
      const nums = [...slice.values, ...(slice.costs || []), slice.cost, slice.previous].filter((v) => v != null);
      if (!nums.length) return { min: 0, max: 1 };
      const dataMin = Math.min(...nums);
      const dataMax = Math.max(...nums);
      const span = dataMax - dataMin || Math.abs(dataMax) || 1;
      return { min: dataMin - span * 0.08, max: dataMax + span * 0.08 };
    },

    showTooltip(idx, e) {
      const slice = this.visibleSlice();
      if (!slice) return;
      if (slice.day) {
        this.tooltip.hidden = slice.values[idx] == null;
        if (this.tooltip.hidden) return;
        const price = this.showsPrice();
        setHtml(this.tooltip, dayTooltipHtml(slice, idx, price ? 'Price' : 'Position value', price ? (v) => formatPrice(v, slice.currency) : formatEur));
        this.placeTooltip(e);
        return;
      }
      if (slice.mode === 'price') return this.showPriceTooltip(slice, idx, e);
      const value = slice.values[idx] ?? 0;
      const cost = slice.costs ? slice.costs[idx] : slice.cost;
      const valueLabel = slice.mode === 'position' ? 'Position value' : 'Lot value';
      const gain = cost != null ? value - cost : null;
      const gainPct = cost > 0 && gain != null ? (gain / cost) * 100 : null;
      setHtml(this.tooltip, `
        <div class="chart-tooltip-date">${formatDay(slice.dates[idx])}</div>
        <div class="chart-tooltip-row">
          <i class="legend-swatch value"></i>
          <span>${valueLabel}</span>
          <strong>${formatEur(value)}</strong>
        </div>
        ${cost != null ? `<div class="chart-tooltip-row">
          <i class="legend-swatch invested"></i>
          <span>Cost</span>
          <strong>${formatEur(cost)}</strong>
        </div>` : ''}
        ${gain != null ? `<div class="chart-tooltip-row">
          <span>Gain / loss</span>
          <strong class="${numberClass(gain)}">${formatSignedEur(gain)}${gainPct != null ? ` (${formatPct(gainPct)})` : ''}</strong>
        </div>` : ''}
      `);
      this.tooltip.hidden = false;
      this.placeTooltip(e);
    },

    showPriceTooltip(slice, idx, e) {
      const row = (swatch, label, value) => `
        <div class="chart-tooltip-row">${swatch ? `<i class="legend-swatch ${swatch}"></i>` : ''}<span>${label}</span><strong>${value}</strong></div>`;
      setHtml(this.tooltip, `
        <div class="chart-tooltip-date">${formatDay(slice.dates[idx])}</div>
        ${row('value', 'Price', formatPrice(slice.values[idx], slice.currency))}
        ${slice.cost != null ? row('invested', 'Your average', formatPrice(slice.cost, slice.currency)) : ''}
        ${this.placedOrders(slice).filter((o) => o.i === idx).map((o) => (
          row(o.sell ? 'sell' : 'buy', `${o.sell ? 'Sold' : 'Bought'} ${formatShares(o.qty)} at ${formatPrice(o.price, slice.currency)}`, formatEur(o.eur))
        )).join('')}
      `);
      this.tooltip.hidden = false;
      this.placeTooltip(e);
    },

    // Each order on the day of the chart it belongs to.
    placedOrders(slice) {
      const last = slice.dates[slice.dates.length - 1];
      return (slice.orders || []).filter((o) => o.date >= slice.dates[0] && o.date <= last)
        .map((o) => ({ ...o, i: slice.dates.findIndex((d) => d >= o.date) }));
    },

    // On the price: a dot per order, as big as the money in it.
    drawOrders(slice, plotW, colors) {
      const orders = this.placedOrders(slice);
      if (!orders.length) return;
      const { ctx } = this;
      const largest = Math.max(...slice.orders.map((o) => o.eur), 1);
      ctx.save();
      ctx.lineWidth = 1.8;
      // The big ones first, so a small one next to it stays visible.
      for (const o of orders.sort((a, b) => b.eur - a.eur)) {
        const x = this.xOf(o.i, slice.dates, plotW);
        const y = this.markY(slice.values, o.i);
        if (y == null) continue;
        const color = o.sell ? chartStyles().error : colors.invested;
        ctx.beginPath();
        ctx.arc(x, y, 3 + 11 * Math.sqrt(o.eur / largest), 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.globalAlpha = 0.28;
        ctx.fill();
        ctx.strokeStyle = color;
        ctx.globalAlpha = 1;
        ctx.stroke();
      }
      ctx.restore();
    },

    // A newly opened position starts from nothing, not from the last one.
    reset() {
      this.drawn = null;
      this.reveal = null;
      this.frame = null;
      this.hoverIndex = null;
      this.sliceMemo = { data: null, range: null, slice: null };
    },

    drawLines(slice) {
      const { plotW, plotH } = this.layout();
      const { ctx, pad } = this;
      this.clear(ctx);
      const range = this.yRange(slice);
      const { colors, card } = chartStyles();
      this.drawAxes(slice, range, plotW, plotH);

      const valuePts = this.points(slice.values, slice, range, plotW, plotH);
      let costPts = [];
      if (slice.costs) costPts = this.points(slice.costs, slice, range, plotW, plotH);
      else if (slice.cost != null) {
        const y = this.yOf(slice.cost, range, plotH);
        costPts = [{ x: pad.left, y }, { x: pad.left + plotW, y }];
      }
      this.frame = { slice, range, plotW, plotH };
      if (slice.day) return this.drawDay(slice, valuePts, range, plotW, plotH);

      ctx.save();
      ctx.beginPath();
      ctx.rect(pad.left - 4, pad.top - 4, plotW + 8, plotH + 8);
      ctx.clip();

      if (costPts.length) {
        ctx.setLineDash([5, 4]);
        ctx.strokeStyle = colors.invested;
        ctx.lineWidth = slice.costs ? 1.6 : 1.5;
        ctx.beginPath();
        tracePolyline(ctx, costPts);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // The area represents the value series; always close it at the bottom of
      // the plot. A cost baseline can put fill above earlier value points.
      fillArea(ctx, valuePts, pad.top + plotH, pad.top, colors);

      ctx.strokeStyle = colors.value;
      ctx.lineWidth = 2.1;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.beginPath();
      traceSmoothLine(ctx, valuePts);
      ctx.stroke();
      ctx.restore();

      if (slice.orders) this.drawOrders(slice, plotW, colors);

      // Each purchase sits on the value line on the day it was bought.
      if (slice.buys?.length) {
        const first = slice.dates[0];
        const last = slice.dates[slice.dates.length - 1];
        const seenBuys = new Set();
        ctx.save();
          ctx.fillStyle = card;
        ctx.strokeStyle = colors.invested;
        ctx.lineWidth = 1.8;
        for (const buy of slice.buys) {
          if (!buy.date || buy.date < first || buy.date > last) continue;
          const i = slice.dates.findIndex((d) => d >= buy.date);
          if (i < 0 || slice.values[i] == null || seenBuys.has(i)) continue;
          seenBuys.add(i);
          const x = this.xOf(i, slice.dates, plotW);
          const y = this.markY(slice.values, i);
          if (y == null) continue;
          ctx.beginPath();
          ctx.arc(x, y, 3.6, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
        ctx.restore();
      }
    },

    mark() {
      const { slice, plotW } = this.frame;
      const i = this.hoverIndex;
      if (i == null || !slice.dates[i]) return;
      const { colors } = chartStyles();
      const x = this.xOf(i, slice.dates, plotW);
      this.markLine(x, colors.text, { dash: [2, 3], alpha: 0.45, width: 1 });
      if (slice.values[i] != null) this.markDot(x, this.markY(slice.values, i), slice.day ? dayColor(slice, slice.values[i]) : colors.value);
      if (slice.costs?.[i] != null) this.markDot(x, this.markY(slice.costs, i), colors.invested);
    },
  };
