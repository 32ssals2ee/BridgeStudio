// Calendar coordinates are civil dates. The host determines local days and hours.
(function () {
  'use strict';
  const el = id => document.getElementById(id);
  const tab = el('tab-activity'), source = el('activitySource'), kind = el('activityKind');
  const body = el('activityData'), year = el('shelfCalendarYear'), status = el('activityStatus');
  const heatmap = el('shelfHeatmap'), scroll = el('shelfCalendarScroll'), tip = el('shelfDayTip');
  const picker = el('shelfDatePicker'), days = el('shelfDateDays'), edit = el('shelfDateOpen');
  const monthYear = el('shelfDateYear'), monthNumber = el('shelfDateMonth');
  const confirm = el('shelfDateApply'), view = el('activityView'), chart = el('activityChart');
  const dayMs = 86400000;
  const serial = key => Date.parse(key + 'T00:00:00Z') / dayMs;
  const keyOf = day => new Date(day * dayMs).toISOString().slice(0, 10);
  const weekday = day => ((day + 3) % 7 + 7) % 7; // Monday = 0
  const monday = day => day - weekday(day);
  const number = n => n.toLocaleString('zh-CN');
  const sum = values => values.reduce((total, value) => total + value, 0);
  const format = new Intl.DateTimeFormat('zh-CN', {dateStyle:'full', timeZone:'UTC'});
  const fullDate = day => format.format(day * dayMs);
  const inRange = (day, range) => !!range && range[0] <= day && day <= range[1];
  const label = ([start, end]) => start === end ? keyOf(start) : keyOf(start) + ' 至 ' + keyOf(end);
  let today, earliest, selection = null, draft, month, request, chosenYear = '';
  let hours, daily, period, interval = 'Month';

  function node(tag, cls, text) {
    const out = document.createElement(tag);
    if (cls) out.className = cls;
    if (text != null) out.textContent = text;
    return out;
  }
  function svg(tag, attributes) {
    const out = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [name, value] of Object.entries(attributes)) out.setAttribute(name, value);
    return out;
  }
  function button(text, title, action) {
    const out = node('button', '', text);
    out.type = 'button';
    out.setAttribute('aria-label', title);
    out.onclick = action;
    return out;
  }
  function option(value, text) {
    const item = node('option', '', text);
    item.value = String(value);
    return item;
  }
  function openWorks([start, end]) {
    hideTip();
    const filter = {scope:source.value, kind:kind.value, date_from:keyOf(start), date_to:keyOf(end)};
    if (!window.MediaShelf?.openPeriod(filter)) status.textContent = '图库暂不可用，请稍后重试。';
  }
  view.onclick = () => openWorks(period);
  function commit(range) {
    selection = range;
    if (range) {
      const span = range[1] - range[0] + 1;
      interval = span <= 31 ? 'Day' : span <= 120 ? 'Week' : 'Month';
    }
    updateYears();
    if (editing()) picker.hidePopover();
    draw();
    edit.focus();
  }
  function updateYears() {
    const years = [...new Set([...daily.keys()].map(day => keyOf(day).slice(0, 4)))].reverse();
    if (!years.includes(chosenYear)) chosenYear = '';
    year.replaceChildren(option('', '近一年'), ...years.map(y => option(y, y + ' 年')));
    if (selection) {
      const custom = option('custom', '自定义');
      custom.disabled = true;
      year.append(custom);
    }
    year.value = selection ? 'custom' : chosenYear;
    year.disabled = !years.length && !selection;
  }
  year.onchange = () => {
    chosenYear = year.value;
    selection = null;
    updateYears();
    draw();
  };

  async function load() {
    request?.abort();
    const {signal} = request = new AbortController();
    hideTip();
    if (editing()) picker.hidePopover();
    status.textContent = '正在统计作品…';
    body.hidden = year.disabled = view.disabled = edit.disabled = true;
    try {
      const catalog = await api('/api/gallery/sources', {cache:'no-store', signal});
      if (signal.aborted) return;
      const previous = source.value;
      source.replaceChildren(option('', '全部目录'), ...catalog.items.map(item => option(item.scope, item.name)));
      if (previous && !catalog.items.some(item => item.scope === previous)) {
        source.value = '';
        throw Error('统计目录已移除，请重新选择目录。');
      }
      source.value = previous;
      const params = new URLSearchParams({scope:source.value, kind:kind.value});
      const data = await api('/api/gallery/calendar?' + params, {cache:'no-store', signal});
      if (signal.aborted) return;
      today = serial(data.today);
      if (!data.hours || !Number.isFinite(today)) throw Error('缺少统计数据，请刷新重试。');
      hours = data.hours;
      const keys = Object.keys(hours).filter(key => key <= data.today).sort();
      daily = new Map(keys.map(key => [serial(key), sum(hours[key])]));
      earliest = keys.length ? serial(keys[0]) : today;
      if (selection) earliest = Math.min(earliest, selection[0]);
      updateYears();
      edit.disabled = false;
      draw();
    } catch (error) {
      if (signal.aborted) return;
      status.textContent = error.code === 'forbidden' ? '请使用本机管理员面板查看创作统计。' :
        '统计读取失败，请检查图库目录并刷新。' + error.message;
    }
  }
  source.onchange = kind.onchange = el('activityRefresh').onclick = load;
  window.CreationStats = {load};

  function showTip(cell, title, detail, action) {
    const rect = cell.getBoundingClientRect();
    tip.replaceChildren(node('strong', '', title), node('span', '', detail));
    if (action) tip.append(node('small', '', action));
    tip.hidden = false;
    const left = Math.min(window.innerWidth - tip.offsetWidth - 8, rect.left + (rect.width - tip.offsetWidth) / 2);
    tip.style.left = Math.max(8, left) + 'px';
    const top = rect.top - tip.offsetHeight - 8;
    tip.style.top = (top > 8 ? top : rect.bottom + 8) + 'px';
  }
  function hideTip() { tip.hidden = true; }
  function dataPoint(cell, title, count) {
    cell.onpointerenter = cell.onfocus = () => showTip(cell, title, number(count) + ' 件作品', '点击查看作品');
    cell.onpointerleave = cell.onblur = hideTip;
  }
  document.addEventListener('scroll', hideTip, true);
  const observer = new MutationObserver(() => {
    if (!tab.classList.contains('active') || tab.closest('main').hidden) {
      request?.abort();
      hideTip();
      if (editing()) picker.hidePopover();
    }
  });
  observer.observe(tab, {attributes:true, attributeFilter:['class']});
  observer.observe(tab.closest('main'), {attributes:true, attributeFilter:['hidden']});

  function draw() {
    hideTip();
    const recent = [monday(today) - 52 * 7, today];
    const annual = y => [serial(y + '-01-01'), Math.min(today, serial(y + '-12-31'))];
    period = selection || (year.value ? annual(year.value) : recent);
    const [start, end] = period;
    const active = [...daily.keys()].filter(day => inRange(day, period));
    const counts = active.map(day => daily.get(day));
    const total = sum(counts);
    el('activityRange').textContent = selection ? label(selection) : '日期范围';
    edit.setAttribute('aria-pressed', String(!!selection));
    el('activityPeriod').textContent = label(period);
    status.textContent = total ? '' : daily.size ? '这段时间没有作品，可切换年份或日期范围。' : '此目录暂无匹配作品。';
    view.disabled = !total;
    body.hidden = false;
    renderMetrics(active, counts, total);
    // Keep the full year around a short selection for orientation and day-to-day comparison.
    let windowRange = period;
    if (selection) {
      const y = keyOf(start).slice(0, 4);
      if (keyOf(end).startsWith(y)) windowRange = annual(y);
      else if (end - start < 364) windowRange = [monday(end) - 52 * 7, end];
    }
    renderCalendar(...windowRange);
    renderTrend();
    const byHour = Array(24).fill(0);
    for (const day of active) hours[keyOf(day)].forEach((count, i) => { byHour[i] += count; });
    renderClock(byHour, total);
  }
  function renderCalendar(start, end) {
    const first = monday(start), weeks = Math.floor((end - first) / 7) + 1;
    const active = [...daily].filter(([day]) => day >= start && day <= end).map(([, count]) => count).sort((a, b) => a - b);
    const levels = [0.25, 0.5, 0.8].map(p => active[Math.floor((active.length - 1) * p)]);
    const focus = selection ? selection[0] : end;
    const cells = [];
    heatmap.style.setProperty('--weeks', weeks);
    for (const row of [0, 2, 4]) {
      const text = node('span', 'ms-cal-weekday', '一二三四五'[row]);
      text.style.gridRow = row + 2;
      cells.push(text);
    }
    for (let day = start; day <= end; day++) {
      const key = keyOf(day), count = daily.get(day) || 0;
      const column = Math.floor((day - first) / 7) + 2;
      if (weekday(day) === 0 && Number(key.slice(8)) <= 7) {
        const month = Number(key.slice(5, 7));
        const text = node('span', 'ms-cal-label', weeks > 54 && month === 1 ? key.slice(0, 4) : month + '月');
        text.style.gridColumn = column;
        cells.push(text);
      }
      const title = fullDate(day);
      const cell = button('', title + '，' + number(count) + ' 件作品', () => openWorks([day, day]));
      cell.dataset.date = key;
      cell.dataset.level = String(count ? 1 + levels.filter(value => count > value).length : 0);
      cell.style.gridColumn = column;
      cell.style.gridRow = weekday(day) + 2;
      cell.tabIndex = day === focus ? 0 : -1;
      if (day === today) cell.setAttribute('aria-current', 'date');
      cell.setAttribute('aria-pressed', String(inRange(day, selection)));
      dataPoint(cell, title, count);
      cells.push(cell);
    }
    heatmap.replaceChildren(...cells);
    revealFocus();
  }
  function revealFocus() {
    const cell = heatmap.querySelector('button[tabindex="0"]');
    if (cell) scroll.scrollLeft = cell.offsetLeft - scroll.clientWidth / 2;
  }
  if (window.ResizeObserver) new ResizeObserver(revealFocus).observe(scroll);

  function points(values, width, height, ceiling) {
    return values.map((v, i) => [values.length === 1 ? width / 2 : width * i / (values.length - 1),
      height - v / ceiling * height]);
  }
  // A monotone curve with horizontal tangents stays within neighboring counts.
  function curve(coords) {
    let path = 'M' + coords[0];
    for (let i = 1; i < coords.length; i++) {
      const [x, y] = coords[i], [prevX, prevY] = coords[i - 1];
      const middle = (prevX + x) / 2;
      path += ' C' + [middle, prevY, middle, y, x, y];
    }
    return path;
  }
  function renderMetrics(active, counts, total) {
    const [start, end] = period, span = end - start + 1;
    const peak = Math.max(0, ...counts);
    el('activityTotal').textContent = number(total);
    el('activityAverage').textContent = '日均 ' + (total / span).toFixed(1) + ' 件';
    el('activityActive').textContent = number(active.length);
    el('activityDays').textContent = '共 ' + number(span) + ' 天';
    el('activityPeak').textContent = number(peak);
    el('activityBestDay').textContent = peak ? keyOf(active[counts.indexOf(peak)]) : '暂无记录';
    let previous, current = 0, best = 0, bestEnd;
    for (const day of daily.keys()) {
      current = previous === day - 1 ? current + 1 : 1;
      if (current > best) { best = current; bestEnd = day; }
      previous = day;
    }
    el('activityRun').textContent = number(best) + ' 天';
    el('activityStreak').textContent = best ? label([bestEnd - best + 1, bestEnd]) : '暂无记录';
    const ring = el('activityRing');
    ring.style.setProperty('--rate', 100 * active.length / span + '%');
    ring.textContent = Math.round(100 * active.length / span) + '%';
    // The sparkline and bars summarize equal time slices of the selected period.
    const slices = Math.min(12, span);
    const totals = Array(slices).fill(0), peaks = Array(slices).fill(0);
    active.forEach((day, i) => {
      const index = Math.floor((day - start) * slices / span);
      totals[index] += counts[i];
      peaks[index] = Math.max(peaks[index], counts[i]);
    });
    const line = svg('svg', {viewBox:'0 -3 100 46', 'aria-hidden':true});
    if (slices > 1) line.append(svg('path', {d:curve(points(totals, 100, 40, Math.max(1, ...totals))),
      fill:'none', stroke:'currentColor', 'stroke-width':2.5}));
    el('activitySpark').replaceChildren(line);
    el('activityBars').replaceChildren(...peaks.map(value => {
      const bar = node('i');
      bar.style.height = 100 * value / Math.max(1, peak) + '%';
      return bar;
    }));
    const streak = el('activityRuns');
    streak.replaceChildren();
    if (best) {
      for (let i = 13; i >= 0; i--) {
        const cell = node('i');
        if (daily.has(bestEnd - i)) cell.className = 'filled';
        streak.append(cell);
      }
    }
  }

  const steps = ['Day', 'Week', 'Month'];
  for (const step of steps) el('activity' + step).onclick = () => { interval = step; renderTrend(); };
  function renderTrend() {
    hideTip();
    const [start, end] = period;
    const buckets = [];
    for (let day = start; day <= end;) {
      const date = new Date(day * dayMs);
      const nextMonth = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) / dayMs;
      const next = interval === 'Day' ? day + 1 : interval === 'Week' ? monday(day) + 7 : nextMonth;
      const last = Math.min(next - 1, end);
      let count = 0;
      for (let i = day; i <= last; i++) count += daily.get(i) || 0;
      buckets.push({range:[day, last], count});
      day = last + 1;
    }
    for (const step of steps) el('activity' + step).setAttribute('aria-pressed', String(step === interval));
    const max = Math.max(1, ...buckets.map(b => b.count));
    const unit = Math.max(1, 10 ** Math.floor(Math.log10(max / 4)));
    const ceiling = Math.ceil(max / (4 * unit)) * 4 * unit;
    const axis = node('div', 'activity-axis');
    for (let i = 4; i >= 0; i--) axis.append(node('span', '', number(i * ceiling / 4)));
    const viewport = node('div', 'activity-viewport');
    const plot = node('div', 'activity-plot');
    plot.style.minWidth = Math.max(1, buckets.length - 1) * (interval === 'Month' ? 46 : 19) + 'px';
    for (let i = 0; i <= 4; i++) {
      const row = node('div', 'activity-grid');
      row.style.top = (i * 25) + '%';
      plot.append(row);
    }
    const width = Math.max(1, buckets.length - 1) * 50;
    const coords = points(buckets.map(b => b.count), width, 170, ceiling);
    const graph = svg('svg', {viewBox:'0 0 ' + width + ' 170', preserveAspectRatio:'none', 'aria-hidden':true});
    const gradient = svg('linearGradient', {id:'activityShade', x1:0, x2:0, y1:0, y2:1});
    gradient.append(svg('stop', {offset:0, 'stop-color':'var(--accent)', 'stop-opacity':0.43}),
      svg('stop', {offset:1, 'stop-color':'var(--accent)', 'stop-opacity':0.015}));
    const stroke = svg('linearGradient', {id:'activityStroke'});
    stroke.append(svg('stop', {offset:0, 'stop-color':'var(--accent2)'}),
      svg('stop', {offset:1, 'stop-color':'var(--accent)'}));
    const path = curve(coords);
    const flat = buckets.every(b => b.count === buckets[0].count);
    graph.append(gradient, stroke,
      svg('path', {d:path + ' V170 H0 Z', fill:'url(#activityShade)'}),
      svg('path', {d:path, stroke:flat ? 'var(--accent)' : 'url(#activityStroke)', fill:'none',
        'vector-effect':'non-scaling-stroke', 'stroke-width':2.6}));
    if (buckets.length > 1) plot.append(graph);
    const stride = interval === 'Month' || buckets.length < 8 ? 1 : 3;
    buckets.forEach(({range, count}, i) => {
      const left = 100 * coords[i][0] / width + '%';
      const title = label(range);
      const point = button('', title + '，' + number(count) + ' 件作品', () => openWorks(range));
      point.style.left = left;
      point.style.top = 100 * coords[i][1] / 170 + '%';
      point.tabIndex = i === buckets.length - 1 ? 0 : -1;
      point.className = 'activity-point';
      if (count && count === max && (!flat || buckets.length === 1)) point.classList.add('high');
      if (buckets.length === 1) {
        point.classList.add('single');
        point.style.setProperty('--height', (170 - coords[i][1]) + 'px');
      }
      dataPoint(point, title, count);
      plot.append(point);
      if (i % stride === 0) {
        const key = keyOf(range[0]);
        const text = node('span', 'activity-tick', interval === 'Month' ? Number(key.slice(5, 7)) + '月' : key.slice(5));
        text.style.left = left;
        plot.append(text);
      }
    });
    viewport.append(plot);
    chart.replaceChildren(axis, viewport);
    viewport.scrollLeft = viewport.scrollWidth;
  }

  function renderClock(counts, total) {
    const dial = el('activityDial'), slots = el('activitySlots');
    const peak = Math.max(...counts);
    const center = node('div', 'activity-center');
    const hourLabel = i => String(i).padStart(2, '0') + ':00';
    function show(i) {
      center.replaceChildren(node('strong', '', hourLabel(i)), node('span', '', number(counts[i]) + ' 件'));
    }
    function reset() {
      center.replaceChildren(node('strong', '', peak ? hourLabel(counts.indexOf(peak)) : '—'), node('span', '', '高峰时段'));
    }
    reset();
    dial.replaceChildren(center);
    slots.replaceChildren();
    const names = ['凌晨', '上午', '下午', '夜间'];
    counts.forEach((value, i) => {
      const item = node('div', 'activity-spoke');
      item.style.transform = 'rotate(' + i * 15 + 'deg)';
      item.style.setProperty('--slot', 'var(--slot-' + Math.floor(i / 6) + ')');
      item.style.setProperty('--size', value / Math.max(1, peak));
      item.setAttribute('aria-label', hourLabel(i) + '，' + number(value) + ' 件');
      item.setAttribute('role', 'img');
      item.onpointerenter = item.onpointerdown = () => show(i);
      item.onpointerleave = reset;
      dial.append(item);
    });
    names.forEach((name, i) => {
      const count = sum(counts.slice(i * 6, i * 6 + 6));
      const percent = Math.round(count / Math.max(1, total) * 100);
      const row = node('div', 'activity-slot');
      row.style.setProperty('--slot', 'var(--slot-' + i + ')');
      row.style.setProperty('--share', percent + '%');
      row.append(node('span', '', name), node('strong', '', number(count)), node('small', '', percent + '%'));
      row.title = hourLabel(i * 6) + ' – ' + hourLabel(i * 6 + 6);
      slots.append(row);
    });
  }

  // One tab stop per grid. A week runs down the heatmap and across the month picker.
  function navigate(grid, horizontal, vertical) {
    grid.onkeydown = event => {
      const cells = [...grid.querySelectorAll('button')];
      const current = cells.indexOf(event.target);
      const delta = {ArrowLeft:-horizontal, ArrowRight:horizontal, ArrowUp:-vertical, ArrowDown:vertical,
        Home:-cells.length, End:cells.length}[event.key];
      if (current < 0 || delta == null) return;
      event.preventDefault();
      const index = Math.max(0, Math.min(cells.length - 1, current + delta));
      const next = cells[index].disabled ? cells.filter(b => !b.disabled).at(delta < 0 ? 0 : -1) : cells[index];
      next?.focus();
    };
    grid.onfocusin = event => {
      for (const cell of grid.querySelectorAll('button')) cell.tabIndex = cell === event.target ? 0 : -1;
    };
  }
  navigate(heatmap, 7, 1);
  navigate(days, 1, 7);
  navigate(chart, 1, 1);

  function paintRange() {
    confirm.disabled = !draft;
    el('shelfDateDraft').textContent = draft ? label(draft) : '点选一天，再点另一天可选范围';
    for (const cell of days.querySelectorAll('button')) {
      const day = serial(cell.dataset.date);
      cell.setAttribute('aria-pressed', String(!!draft?.includes(day)));
      cell.classList.toggle('ms-in-range', inRange(day, draft));
    }
  }
  function choose(day) {
    if (!draft) draft = [day, day];
    else if (draft[0] === draft[1]) draft = [Math.min(day, draft[0]), Math.max(day, draft[0])];
    else draft = null;
    paintRange();
  }
  const monthOf = day => {
    const date = new Date(day * dayMs);
    return date.getUTCFullYear() * 12 + date.getUTCMonth();
  };
  function showMonth(value) {
    const lower = monthOf(earliest), upper = monthOf(today);
    month = Math.max(lower, Math.min(upper, value));
    const y = Math.floor(month / 12), m = month % 12;
    monthYear.value = String(y);
    monthNumber.replaceChildren();
    for (let i = 0; i < 12; i++) {
      if (y * 12 + i >= lower && y * 12 + i <= upper) monthNumber.append(option(i, i + 1 + ' 月'));
    }
    monthNumber.value = String(m);
    el('shelfDatePrev').disabled = month === lower;
    el('shelfDateNext').disabled = month === upper;
    const start = Date.UTC(y, m, 1) / dayMs, next = Date.UTC(y, m + 1, 1) / dayMs;
    const first = monday(start), last = Math.min(today, next - 1);
    const focus = draft && inRange(draft[0], [start, last]) ? draft[0] : last;
    days.replaceChildren();
    for (let day = first; day < first + 42; day++) {
      const key = keyOf(day);
      const cell = button(String(Number(key.slice(8))), fullDate(day), () => choose(day));
      cell.dataset.date = key;
      cell.disabled = day < start || day >= next || day < earliest || day > today;
      cell.tabIndex = day === focus ? 0 : -1;
      if (day === today) cell.setAttribute('aria-current', 'date');
      days.append(cell);
    }
    paintRange();
  }
  function editing() { return picker.matches?.(':popover-open'); }
  function position() {
    const rect = edit.getBoundingClientRect();
    const top = Math.max(8, Math.min(window.innerHeight - 428, rect.bottom + 6));
    picker.style.left = Math.max(8, Math.min(window.innerWidth - 344, rect.left)) + 'px';
    picker.style.top = top + 'px';
  }
  picker.addEventListener('beforetoggle', event => {
    if (event.newState !== 'open') return;
    if (!Number.isFinite(today) || body.hidden) { event.preventDefault(); return; }
    hideTip();
    draft = selection;
    monthYear.replaceChildren();
    for (let y = Math.floor(monthOf(today) / 12); y >= Math.floor(monthOf(earliest) / 12); y--) {
      monthYear.append(option(y, y + ' 年'));
    }
    el('shelfDateClear').disabled = !selection;
    showMonth(monthOf(draft ? draft[0] : period[1]));
    position();
  });
  window.addEventListener('resize', () => { hideTip(); if (editing()) position(); });
  monthYear.onchange = () => showMonth(Number(monthYear.value) * 12 + month % 12);
  monthNumber.onchange = () => showMonth(month - month % 12 + Number(monthNumber.value));
  el('shelfDatePrev').onclick = () => showMonth(month - 1);
  el('shelfDateNext').onclick = () => showMonth(month + 1);
  el('shelfDateCancel').onclick = () => picker.hidePopover();
  el('shelfDateClear').onclick = () => commit(null);
  confirm.onclick = () => commit(draft);
})();
