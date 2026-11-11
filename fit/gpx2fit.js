/*
 * gpx2fit.js — GPX → FIT 转换核心（浏览器 / Node 双用，零依赖）
 *
 * 从 gpx2fit.py 逐函数移植，生成结果与原 Python 实现逐字节一致。
 * 全部计算在本地完成：不上传文件、不请求接口、不依赖任何 CDN 或 WASM 运行时。
 *
 * 浏览器：window.GPX2FIT.convertGpxToFit(text, options)
 * Node  ：require('./gpx2fit.js').convertGpxToFit(text, options)
 * 返回  ：{ fitBytes: Uint8Array, summary: Object }
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.GPX2FIT = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ---------------------------------------------------------------- 常量
  var GARMIN_EPOCH_OFFSET = 631065600;             // 1989-12-31 00:00:00 UTC
  var SEMICIRCLES_PER_DEGREE = Math.pow(2, 31) / 180.0;
  var DEG_TO_RAD = Math.PI / 180.0;
  var FIT_HEADER_SIZE = 14;
  var FIT_PROTOCOL_VERSION = 0x10;
  var FIT_PROFILE_VERSION = 2140;

  var CRC_TABLE = [
    0x0000, 0xCC01, 0xD801, 0x1400, 0xF001, 0x3C00, 0x2800, 0xE401,
    0xA001, 0x6C00, 0x7800, 0xB401, 0x5000, 0x9C01, 0x8801, 0x4400
  ];

  // name: [base_type_code, size, invalid_value]
  var BASE_TYPES = {
    'enum':    [0x00, 1, 0xFF],
    'sint8':   [0x01, 1, 0x7F],
    'uint8':   [0x02, 1, 0xFF],
    'sint16':  [0x83, 2, 0x7FFF],
    'uint16':  [0x84, 2, 0xFFFF],
    'sint32':  [0x85, 4, 0x7FFFFFFF],
    'uint32':  [0x86, 4, 0xFFFFFFFF],
    'string':  [0x07, 1, 0x00],
    'float32': [0x88, 4, null],
    'uint8z':  [0x8A, 1, 0x00],
    'uint16z': [0x8B, 2, 0x00],
    'uint32z': [0x8C, 4, 0x00]
  };

  var RANGES = {
    'enum':    [0, 0xFE], 'uint8':  [0, 0xFE], 'uint8z':  [1, 0xFE],
    'sint8':   [-128, 127],
    'uint16':  [0, 0xFFFE], 'uint16z': [1, 0xFFFE], 'sint16': [-32768, 32767],
    'uint32':  [0, 0xFFFFFFFE], 'uint32z': [1, 0xFFFFFFFE],
    'sint32':  [-2147483648, 2147483647]
  };

  var SPORT_ENUM = {
    'cycling': 2, 'running': 1, 'hiking': 17,
    'walking': 11, 'swimming': 5, 'generic': 0
  };
  var SPORT_DEFAULT_SPEED = {
    'cycling': 20.0, 'running': 10.0, 'hiking': 4.5,
    'walking': 4.5, 'swimming': 2.5, 'generic': 12.0
  };

  var WANTED_EXT = { hr: 1, cad: 1, atemp: 1, heartrate: 1, cadence: 1 };

  // ---------------------------------------------------------------- 数值语义
  // Python round() 是「四舍六入五成双」，JS Math.round() 是 half-up，必须自己实现
  function pyRound(x) {
    if (!isFinite(x)) return x;
    var f = Math.floor(x);
    var d = x - f;
    if (d < 0.5) return f;
    if (d > 0.5) return f + 1;
    return (f % 2 === 0) ? f : f + 1;
  }

  // Python int(float) 向零截断
  function pyInt(x) { return x < 0 ? Math.ceil(x) : Math.floor(x); }

  function pyRoundTo(x, digits) {
    var f = Math.pow(10, digits);
    return pyRound(x * f) / f;
  }

  function sumRange(arr, from, to) {
    var s = 0;
    for (var i = from; i < to; i++) s += arr[i];
    return s;
  }

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }

  // ---------------------------------------------------------------- CRC-16
  function fitCrc(bytes, crc) {
    crc = crc || 0;
    for (var i = 0; i < bytes.length; i++) {
      var b = bytes[i];
      var tmp = CRC_TABLE[crc & 0xF];
      crc = (crc >>> 4) & 0x0FFF;
      crc = crc ^ tmp ^ CRC_TABLE[b & 0xF];
      tmp = CRC_TABLE[crc & 0xF];
      crc = (crc >>> 4) & 0x0FFF;
      crc = crc ^ tmp ^ CRC_TABLE[(b >>> 4) & 0xF];
    }
    return crc & 0xFFFF;
  }

  // ---------------------------------------------------------------- 字节写入
  function Writer() { this.buf = []; }
  Writer.prototype.u8 = function (v) { this.buf.push(v & 0xFF); };
  Writer.prototype.i8 = function (v) { this.buf.push(v & 0xFF); };
  Writer.prototype.u16 = function (v) {
    v &= 0xFFFF; this.buf.push(v & 0xFF, (v >>> 8) & 0xFF);
  };
  Writer.prototype.i16 = function (v) { this.u16(v); };
  Writer.prototype.u32 = function (v) {
    v >>>= 0;
    this.buf.push(v & 0xFF, (v >>> 8) & 0xFF, (v >>> 16) & 0xFF, (v >>> 24) & 0xFF);
  };
  Writer.prototype.i32 = function (v) { this.u32(v); };
  Writer.prototype.f32 = function (v) {
    var tmp = new DataView(new ArrayBuffer(4));
    tmp.setFloat32(0, v, true);
    for (var i = 0; i < 4; i++) this.buf.push(tmp.getUint8(i));
  };
  Writer.prototype.toUint8Array = function () { return Uint8Array.from(this.buf); };

  // 对应 Python _pack()：None / NaN 写无效值，其余 clamp 后按小端写入
  function packValue(typ, value, out) {
    var info = BASE_TYPES[typ];
    var size = info[1];
    var invalid = info[2];
    var v;
    if (value === null || value === undefined ||
        (typeof value === 'number' && !isFinite(value)) ||
        typeof value === 'string') {
      v = invalid;
    } else {
      v = pyRound(value);
      var r = RANGES[typ];
      v = Math.max(r[0], Math.min(r[1], v));
    }
    if (typ === 'sint8') out.i8(v);
    else if (typ === 'sint16') out.i16(v);
    else if (typ === 'sint32') out.i32(v);
    else if (typ === 'float32') out.f32(v);
    else if (size === 1) out.u8(v);
    else if (size === 2) out.u16(v);
    else out.u32(v);
  }

  // ---------------------------------------------------------------- FIT 编码器
  function FitEncoder() {
    this.w = new Writer();
    this.signatures = {};
    this.nextLocal = 0;
  }
  FitEncoder.prototype.add = function (globalNum, fields) {
    var key = globalNum + '|';
    for (var i = 0; i < fields.length; i++) key += fields[i][0] + ':' + fields[i][1] + ',';
    var local = this.signatures[key];
    if (local === undefined) {
      if (this.nextLocal > 15) throw new Error('local message type 数量超限');
      local = this.nextLocal++;
      this.signatures[key] = local;
      this.writeDefinition(local, globalNum, fields);
    }
    this.w.u8(local);
    for (var j = 0; j < fields.length; j++) packValue(fields[j][1], fields[j][2], this.w);
  };
  FitEncoder.prototype.writeDefinition = function (local, globalNum, fields) {
    this.w.u8(0x40 | local);
    this.w.u8(0x00);
    this.w.u8(0x00);
    this.w.u16(globalNum);
    this.w.u8(fields.length);
    for (var i = 0; i < fields.length; i++) {
      var info = BASE_TYPES[fields[i][1]];
      this.w.u8(fields[i][0]);
      this.w.u8(info[1]);
      this.w.u8(info[0]);
    }
  };
  FitEncoder.prototype.toBytes = function () {
    var body = this.w.toUint8Array();
    var header = new Uint8Array(FIT_HEADER_SIZE);
    header[0] = FIT_HEADER_SIZE;
    header[1] = FIT_PROTOCOL_VERSION;
    header[2] = FIT_PROFILE_VERSION & 0xFF;
    header[3] = (FIT_PROFILE_VERSION >>> 8) & 0xFF;
    var sz = body.length >>> 0;
    header[4] = sz & 0xFF;
    header[5] = (sz >>> 8) & 0xFF;
    header[6] = (sz >>> 16) & 0xFF;
    header[7] = (sz >>> 24) & 0xFF;
    header[8] = 0x2E; header[9] = 0x46; header[10] = 0x49; header[11] = 0x54; // .FIT
    var hcrc = fitCrc(header.subarray(0, 12), 0);
    header[12] = hcrc & 0xFF;
    header[13] = (hcrc >>> 8) & 0xFF;

    var all = new Uint8Array(FIT_HEADER_SIZE + body.length + 2);
    all.set(header, 0);
    all.set(body, FIT_HEADER_SIZE);
    var crc = fitCrc(all.subarray(0, FIT_HEADER_SIZE + body.length), 0);
    all[FIT_HEADER_SIZE + body.length] = crc & 0xFF;
    all[FIT_HEADER_SIZE + body.length + 1] = (crc >>> 8) & 0xFF;
    return all;
  };

  // ---------------------------------------------------------------- 轻量 XML
  // 自带解析器而非 DOMParser：浏览器与 Node 走完全相同的解析逻辑，便于逐字节回归
  function localName(tag) {
    var s = String(tag || '');
    var i = s.lastIndexOf('}');
    if (i >= 0) s = s.slice(i + 1);
    var j = s.lastIndexOf(':');
    if (j >= 0) s = s.slice(j + 1);
    return s.toLowerCase();
  }

  function decodeEntities(s) {
    return s.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, function (all, e) {
      if (e.charAt(0) === '#') {
        var code = (e.charAt(1) === 'x' || e.charAt(1) === 'X')
          ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return isFinite(code) ? String.fromCodePoint(code) : all;
      }
      return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[e] || all;
    });
  }

  function findTagEnd(s, start) {
    var quote = '';
    for (var i = start + 1; i < s.length; i++) {
      var c = s.charAt(i);
      if (quote) { if (c === quote) quote = ''; }
      else if (c === '"' || c === "'") quote = c;
      else if (c === '>') return i;
    }
    return -1;
  }

  function parseAttrs(s) {
    var attrs = {};
    var re = /([^\s=/>]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
    var m;
    while ((m = re.exec(s)) !== null) {
      attrs[localName(m[1])] = decodeEntities(m[3] !== undefined ? m[3] : m[4]);
    }
    return attrs;
  }

  function parseXml(text) {
    var flat = [];
    var stack = [];
    var rootNode = null;
    var i = 0, n = text.length;
    while (i < n) {
      var lt = text.indexOf('<', i);
      if (lt < 0) break;
      if (lt > i && stack.length) {
        var top = stack[stack.length - 1];
        if (!top.hasChild) top.text += decodeEntities(text.slice(i, lt));
      }
      if (text.substr(lt, 4) === '<!--') {
        var ce = text.indexOf('-->', lt + 4);
        i = ce < 0 ? n : ce + 3; continue;
      }
      if (text.substr(lt, 9) === '<![CDATA[') {
        var cd = text.indexOf(']]>', lt + 9);
        var raw = text.slice(lt + 9, cd < 0 ? n : cd);
        if (stack.length) {
          var tp = stack[stack.length - 1];
          if (!tp.hasChild) tp.text += raw;
        }
        i = cd < 0 ? n : cd + 3; continue;
      }
      if (text.substr(lt, 2) === '<?') {
        var pe = text.indexOf('?>', lt + 2);
        i = pe < 0 ? n : pe + 2; continue;
      }
      if (text.substr(lt, 2) === '<!') {
        var de = text.indexOf('>', lt + 2);
        i = de < 0 ? n : de + 1; continue;
      }
      var gt = findTagEnd(text, lt);
      if (gt < 0) break;
      var rawTag = text.slice(lt + 1, gt);
      i = gt + 1;
      if (rawTag.charAt(0) === '/') { stack.pop(); continue; }
      var selfClose = /\/\s*$/.test(rawTag);
      if (selfClose) rawTag = rawTag.replace(/\/\s*$/, '');
      var nameMatch = rawTag.match(/^\s*([^\s/>]+)/);
      if (!nameMatch) continue;
      var node = {
        name: localName(nameMatch[1]),
        attrs: parseAttrs(rawTag.slice(nameMatch[0].length)),
        children: [],
        text: '',
        hasChild: false
      };
      flat.push(node);
      if (stack.length) {
        var parent = stack[stack.length - 1];
        parent.children.push(node);
        parent.hasChild = true;
      } else if (!rootNode) {
        rootNode = node;
      }
      if (!selfClose) stack.push(node);
    }
    return { root: rootNode, flat: flat };
  }

  // ---------------------------------------------------------------- 时间解析
  // 内部统一用「UTC 浮点秒」表示，避免 JS Date 只有毫秒精度造成插值误差
  function parseTime(text) {
    if (text === null || text === undefined) return null;
    var s = String(text).trim();
    if (!s) return null;
    if (/[Zz]$/.test(s)) s = s.slice(0, -1) + '+00:00';
    var m = s.match(/^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d+))?\s*([+-]\d{2}:?\d{2}|[+-]\d{2})?$/);
    if (!m) {
      // Python 侧的 strptime 兜底格式：YYYY/MM/DD HH:MM:SS
      m = s.match(/^(\d{4})\/(\d{2})\/(\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2}))?$/);
      if (!m) return null;
    }
    var y = +m[1], mo = +m[2], d = +m[3];
    var h = +m[4], mi = +m[5], se = m[6] ? +m[6] : 0;
    var frac = m[7] ? parseFloat('0.' + m[7]) : 0;
    var base = Date.UTC(y, mo - 1, d, h, mi, se) / 1000 + frac;
    var tz = m[8];
    if (tz) {
      var sign = tz.charAt(0) === '-' ? -1 : 1;
      var body = tz.slice(1).replace(':', '');
      var th = +(body.slice(0, 2) || 0);
      var tm = +(body.slice(2, 4) || 0);
      base -= sign * (th * 3600 + tm * 60);
    }
    return base;
  }

  function normalizeStartTime(v) {
    if (v === null || v === undefined || v === '') return null;
    if (typeof v === 'number') return v;
    return parseTime(v);
  }

  function formatUtc8(sec) {
    var d = new Date((Math.floor(sec) + 8 * 3600) * 1000);
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate()) +
      ' ' + pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + ':' + pad2(d.getUTCSeconds());
  }

  function formatDuration(seconds) {
    var s = pyRound(seconds);
    var h = Math.floor(s / 3600);
    var rem = s % 3600;
    var m = Math.floor(rem / 60);
    var ss = rem % 60;
    return h ? h + '小时' + pad2(m) + '分' + pad2(ss) + '秒'
             : m + '分' + pad2(ss) + '秒';
  }

  // ---------------------------------------------------------------- GPX 解析
  function decodeInput(data) {
    if (typeof data === 'string') return data;
    if (typeof Uint8Array !== 'undefined' && data instanceof Uint8Array) {
      return new TextDecoder('utf-8').decode(data);
    }
    if (typeof ArrayBuffer !== 'undefined' && data instanceof ArrayBuffer) {
      return new TextDecoder('utf-8').decode(new Uint8Array(data));
    }
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(data)) return data.toString('utf8');
    return String(data);
  }

  function walkValues(node, wanted, out) {
    for (var i = 0; i < node.children.length; i++) {
      var child = node.children[i];
      if (wanted[child.name]) {
        var v = parseFloat(child.text);
        if (!isNaN(v)) out[child.name] = v;
      }
      walkValues(child, wanted, out);
    }
  }

  function parseGpx(data) {
    var text = decodeInput(data);
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    var parsed = parseXml(text);
    if (!parsed.root) throw new Error('GPX 文件格式有误，无法解析。');

    var track = [], route = [];
    for (var k = 0; k < parsed.flat.length; k++) {
      var elem = parsed.flat[k];
      if (elem.name !== 'trkpt' && elem.name !== 'rtept') continue;
      var lat = parseFloat(elem.attrs.lat);
      var lon = parseFloat(elem.attrs.lon);
      if (isNaN(lat) || isNaN(lon)) continue;
      if (!(lat >= -90 && lat <= 90) || !(lon >= -180 && lon <= 180)) continue;

      var ele = null, tm = null, meta = {};
      for (var c = 0; c < elem.children.length; c++) {
        var child = elem.children[c];
        if (child.name === 'ele') {
          var ev = parseFloat(child.text);
          if (!isNaN(ev)) ele = ev;
        } else if (child.name === 'time') {
          tm = parseTime(child.text);
        } else if (child.name === 'extensions') {
          walkValues(child, WANTED_EXT, meta);
        }
      }
      var hr = meta.hr !== undefined ? meta.hr : meta.heartrate;
      var cad = meta.cad !== undefined ? meta.cad : meta.cadence;
      if (hr === undefined) hr = null;
      if (cad === undefined) cad = null;
      if (hr !== null && !(hr >= 30 && hr <= 250)) hr = null;
      if (cad !== null && !(cad >= 0 && cad <= 255)) cad = null;

      var point = { lat: lat, lon: lon, ele: ele, time: tm, hr: hr, cad: cad };
      (elem.name === 'trkpt' ? track : route).push(point);
    }
    var points = track.length ? track : route;
    if (!points.length) {
      throw new Error('没有在文件里找到轨迹点（trkpt / rtept），请确认这是 GPS 轨迹 GPX。');
    }
    return points;
  }

  // ---------------------------------------------------------------- 几何 / 预处理
  function haversineDistance(lat1, lon1, lat2, lon2) {
    var a1 = lat1 * DEG_TO_RAD, o1 = lon1 * DEG_TO_RAD;
    var a2 = lat2 * DEG_TO_RAD, o2 = lon2 * DEG_TO_RAD;
    var dlat = a2 - a1, dlon = o2 - o1;
    var a = Math.pow(Math.sin(dlat / 2), 2) +
            Math.cos(a1) * Math.cos(a2) * Math.pow(Math.sin(dlon / 2), 2);
    var c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return 6371000.0 * c;
  }

  function cleanPoints(points) {
    var cleaned = [];
    for (var i = 0; i < points.length; i++) {
      var p = points[i];
      if (cleaned.length) {
        var prev = cleaned[cleaned.length - 1];
        if (Math.abs(prev.lat - p.lat) < 1e-9 && Math.abs(prev.lon - p.lon) < 1e-9) {
          if (p.time !== null && prev.time === null) prev.time = p.time;
          if (p.hr !== null) prev.hr = p.hr;
          if (p.ele !== null && prev.ele === null) prev.ele = p.ele;
          continue;
        }
      }
      cleaned.push(p);
    }
    return cleaned;
  }

  function fillAndNormalizeTime(points, distances, fallbackSpeedKmh, startTime) {
    var speedMs = Math.max(0.5, fallbackSpeedKmh * 1000 / 3600);
    var known = [];
    for (var i = 0; i < points.length; i++) {
      if (points[i].time !== null && points[i].time !== undefined) known.push(i);
    }
    if (known.length === 0) {
      var total = sumRange(distances, 0, distances.length) / speedMs;
      var start = (startTime !== null && startTime !== undefined)
        ? startTime : (Math.floor(Date.now() / 1000) - total);
      var t = start;
      for (var i = 0; i < points.length; i++) {
        if (i > 0) t = t + distances[i] / speedMs;
        points[i].time = t;
      }
    } else {
      var first = known[0], last = known[known.length - 1];
      for (var i = first - 1; i >= 0; i--) {
        points[i].time = points[i + 1].time - Math.max(distances[i + 1] / speedMs, 0.01);
      }
      for (var i = last + 1; i < points.length; i++) {
        points[i].time = points[i - 1].time + Math.max(distances[i] / speedMs, 0.01);
      }
      for (var k = 0; k < known.length - 1; k++) {
        var a = known[k], b = known[k + 1];
        if (b - a <= 1) continue;
        var segDist = sumRange(distances, a, b);
        var span = points[b].time - points[a].time;
        if (span <= 0) span = Math.max(segDist / speedMs, 1.0);
        var acc = 0.0;
        for (var i = a + 1; i < b; i++) {
          acc += distances[i];
          var ratio = segDist > 0 ? acc / segDist : (i - a) / (b - a);
          points[i].time = points[a].time + span * ratio;
        }
      }
    }
    for (var i = 1; i < points.length; i++) {
      if (points[i].time <= points[i - 1].time) points[i].time = points[i - 1].time + 1;
    }
  }

  function thinPoints(points, thinningMeters, maxPoints) {
    if (thinningMeters && thinningMeters > 0) {
      var kept = [points[0]];
      var acc = 0.0;
      for (var i = 1; i < points.length; i++) {
        acc += haversineDistance(points[i - 1].lat, points[i - 1].lon,
                                 points[i].lat, points[i].lon);
        if (acc >= thinningMeters || i === points.length - 1) {
          kept.push(points[i]);
          acc = 0.0;
        }
      }
      points = kept;
    }
    if (points.length > maxPoints) {
      var step = points.length / maxPoints;
      var picked = [];
      for (var i = 0; i < maxPoints - 1; i++) picked.push(points[pyRound(i * step)]);
      picked.push(points[points.length - 1]);
      var seen = new Set();
      var dedup = [];
      for (var i = 0; i < picked.length; i++) {
        if (!seen.has(picked[i])) { seen.add(picked[i]); dedup.push(picked[i]); }
      }
      points = dedup;
    }
    return points;
  }

  // ---------------------------------------------------------------- 主流程
  function convertGpxToFit(gpxData, options) {
    options = options || {};
    var sport = options.sport || 'cycling';
    var fb = (options.fallbackSpeedKmh === undefined || options.fallbackSpeedKmh === null)
      ? (SPORT_DEFAULT_SPEED[sport] !== undefined ? SPORT_DEFAULT_SPEED[sport] : 12.0)
      : options.fallbackSpeedKmh;
    var fallbackSpeedKmh = parseFloat(fb || 12.0);
    var thinningMeters = options.thinningMeters === undefined ? 0.0 : (parseFloat(options.thinningMeters) || 0.0);
    var maxPoints = options.maxPoints === undefined ? 50000 : options.maxPoints;
    var startTime = normalizeStartTime(options.startTime);

    var points = cleanPoints(parseGpx(gpxData));

    var distances = [0.0];
    for (var i = 1; i < points.length; i++) {
      distances.push(haversineDistance(points[i - 1].lat, points[i - 1].lon,
                                       points[i].lat, points[i].lon));
    }
    fillAndNormalizeTime(points, distances, fallbackSpeedKmh, startTime);
    points = thinPoints(points, thinningMeters, maxPoints);
    if (points.length < 2) throw new Error('有效轨迹点太少，无法生成 FIT 文件。');

    distances = [0.0];
    for (var i = 1; i < points.length; i++) {
      distances.push(haversineDistance(points[i - 1].lat, points[i - 1].lon,
                                       points[i].lat, points[i].lon));
    }
    var cum = [0.0];
    for (var i = 1; i < distances.length; i++) cum.push(cum[cum.length - 1] + distances[i]);
    var totalDistance = cum[cum.length - 1];

    // 瞬时速度 + 三点平滑
    var rawSpeed = new Array(points.length).fill(0.0);
    for (var i = 1; i < points.length; i++) {
      var dt = points[i].time - points[i - 1].time;
      rawSpeed[i] = dt > 0 ? distances[i] / dt : 0.0;
    }
    rawSpeed[0] = rawSpeed.length > 1 ? rawSpeed[1] : 0.0;
    var speeds = [];
    for (var i = 0; i < points.length; i++) {
      var from = Math.max(0, i - 1), to = Math.min(points.length, i + 2);
      var v = sumRange(rawSpeed, from, to) / (to - from);
      speeds.push(Math.max(0.0, Math.min(30.0, v)));
    }

    // 海拔：过半点有 ele 才写入
    var eleCount = 0;
    for (var i = 0; i < points.length; i++) if (points[i].ele !== null) eleCount++;
    var hasEle = eleCount >= points.length * 0.5;
    var ascent = 0.0, descent = 0.0;
    if (hasEle) {
      var lastEle = null;
      for (var i = 0; i < points.length; i++) {
        if (points[i].ele === null) points[i].ele = lastEle;
        else lastEle = points[i].ele;
      }
      if (lastEle === null) hasEle = false;
    }
    if (hasEle) {
      var base = 0.0;
      for (var i = 0; i < points.length; i++) {
        if (points[i].ele !== null) { base = points[i].ele; break; }
      }
      for (var i = 0; i < points.length; i++) {
        if (points[i].ele === null) points[i].ele = base;
      }
      var smoothed = [];
      for (var i = 0; i < points.length; i++) {
        var from = Math.max(0, i - 2), to = Math.min(points.length, i + 3);
        var s = 0.0;
        for (var j = from; j < to; j++) s += points[j].ele;
        smoothed.push(s / (to - from));
      }
      var prev = smoothed[0];
      for (var i = 1; i < smoothed.length; i++) {
        var diff = smoothed[i] - prev;
        if (diff > 0) ascent += diff;
        else descent -= diff;
        prev = smoothed[i];
      }
    }

    var hrs = [], cads = [];
    for (var i = 0; i < points.length; i++) {
      if (points[i].hr !== null) hrs.push(points[i].hr);
      if (points[i].cad !== null) cads.push(points[i].cad);
    }
    var hasHr = hrs.length >= points.length * 0.5;
    var hasCad = cads.length >= points.length * 0.5;

    var startDt = points[0].time;
    var endDt = points[points.length - 1].time;
    var elapsed = Math.max(1.0, endDt - startDt);

    // 净位移速度判定静止
    var NET_WINDOW = 2;
    var MOVING_THRESHOLD_MS = 0.5;
    var netSpeeds = new Array(points.length).fill(0.0);
    for (var i = 0; i < points.length; i++) {
      var a = Math.max(0, i - NET_WINDOW);
      var b = Math.min(points.length - 1, i + NET_WINDOW);
      if (b > a) {
        var straight = haversineDistance(points[a].lat, points[a].lon,
                                         points[b].lat, points[b].lon);
        var dt2 = points[b].time - points[a].time;
        netSpeeds[i] = dt2 > 0 ? straight / dt2 : 0.0;
      }
    }

    var movingTime = 0.0;
    for (var i = 1; i < points.length; i++) {
      var dt3 = points[i].time - points[i - 1].time;
      if (netSpeeds[i] >= MOVING_THRESHOLD_MS) movingTime += dt3;
    }
    if (movingTime < 5.0) movingTime = elapsed;
    movingTime = Math.min(movingTime, elapsed);
    var pausedTime = Math.max(0.0, elapsed - movingTime);

    var avgSpeed = totalDistance / movingTime;
    var maxSpeed = speeds.length ? Math.max.apply(null, speeds) : 0.0;
    var avgHr = hrs.length ? pyRound(sumRange(hrs, 0, hrs.length) / hrs.length) : null;
    var maxHr = hrs.length ? pyInt(Math.max.apply(null, hrs)) : null;
    var avgCad = cads.length ? pyRound(sumRange(cads, 0, cads.length) / cads.length) : null;
    var maxCad = cads.length ? pyInt(Math.max.apply(null, cads)) : null;

    var startTs = pyInt(startDt) - GARMIN_EPOCH_OFFSET;
    var endTs = pyInt(endDt) - GARMIN_EPOCH_OFFSET;
    var sportId = SPORT_ENUM[sport] !== undefined ? SPORT_ENUM[sport] : 0;

    // 连续静止段 >= 10 秒 → timer stop/start 事件
    var MIN_PAUSE_SECONDS = 10.0;
    var pauseMarks = [];
    var idx = 1, nPts = points.length;
    while (idx < nPts) {
      if (netSpeeds[idx] < MOVING_THRESHOLD_MS) {
        var j = idx;
        while (j < nPts && netSpeeds[j] < MOVING_THRESHOLD_MS) j++;
        if (points[j - 1].time - points[idx - 1].time >= MIN_PAUSE_SECONDS) {
          pauseMarks.push([idx, 'stop', points[idx - 1].time]);
          pauseMarks.push([j, 'start', points[Math.min(j, nPts - 1)].time]);
        }
        idx = j;
      } else {
        idx++;
      }
    }

    var enc = new FitEncoder();
    enc.add(0, [
      [0, 'enum', 4], [1, 'uint16', 1], [2, 'uint16', 0],
      [3, 'uint32z', 0x1A2B3C4D], [4, 'uint32', startTs]
    ]);

    var marksAt = {};
    for (var i = 0; i < pauseMarks.length; i++) {
      var mk = pauseMarks[i];
      if (!marksAt[mk[0]]) marksAt[mk[0]] = [];
      marksAt[mk[0]].push([mk[1], mk[2]]);
    }
    function timerEvent(kind, ts) {
      enc.add(21, [
        [253, 'uint32', pyInt(ts) - GARMIN_EPOCH_OFFSET],
        [0, 'enum', 0],
        [1, 'enum', kind === 'stop' ? 1 : 0]
      ]);
    }

    // --- Record (20)
    for (var i = 0; i < points.length; i++) {
      var p = points[i];
      var at = marksAt[i];
      if (at) for (var q = 0; q < at.length; q++) timerEvent(at[q][0], at[q][1]);
      var fields = [
        [253, 'uint32', pyInt(p.time) - GARMIN_EPOCH_OFFSET],
        [0, 'sint32', degToSemicircles(p.lat)],
        [1, 'sint32', degToSemicircles(p.lon)]
      ];
      if (hasEle) fields.push([2, 'uint16', pyRound((p.ele + 500.0) * 5.0)]);
      if (hasHr) fields.push([3, 'uint8', p.hr]);
      if (hasCad) fields.push([4, 'uint8', p.cad]);
      fields.push([5, 'uint32', pyRound(cum[i] * 100.0)]);
      fields.push([6, 'uint16', pyRound(speeds[i] * 1000.0)]);
      enc.add(20, fields);
    }
    var tail = marksAt[points.length];
    if (tail) for (var q = 0; q < tail.length; q++) timerEvent(tail[q][0], tail[q][1]);

    // --- Lap (19)
    var lapFields = [
      [253, 'uint32', endTs], [0, 'enum', 9], [1, 'enum', 1],
      [2, 'uint32', startTs],
      [3, 'sint32', degToSemicircles(points[0].lat)],
      [4, 'sint32', degToSemicircles(points[0].lon)],
      [5, 'sint32', degToSemicircles(points[points.length - 1].lat)],
      [6, 'sint32', degToSemicircles(points[points.length - 1].lon)],
      [7, 'uint32', pyInt(elapsed * 1000)],
      [8, 'uint32', pyInt(movingTime * 1000)],
      [9, 'uint32', pyRound(totalDistance * 100)]
    ];
    if (hasEle) lapFields.push([21, 'uint16', pyRound(ascent)], [22, 'uint16', pyRound(descent)]);
    lapFields.push([13, 'uint16', pyRound(avgSpeed * 1000)], [14, 'uint16', pyRound(maxSpeed * 1000)]);
    if (hasHr) lapFields.push([15, 'uint8', avgHr], [16, 'uint8', maxHr]);
    if (hasCad) lapFields.push([17, 'uint8', avgCad], [18, 'uint8', maxCad]);
    enc.add(19, lapFields);

    // --- Session (18)
    var sessionFields = [
      [253, 'uint32', endTs], [0, 'enum', 8], [1, 'enum', 1],
      [2, 'uint32', startTs],
      [3, 'sint32', degToSemicircles(points[0].lat)],
      [4, 'sint32', degToSemicircles(points[0].lon)],
      [5, 'enum', sportId], [6, 'enum', 0],
      [7, 'uint32', pyInt(elapsed * 1000)],
      [8, 'uint32', pyInt(movingTime * 1000)],
      [9, 'uint32', pyRound(totalDistance * 100)],
      [14, 'uint16', pyRound(avgSpeed * 1000)],
      [15, 'uint16', pyRound(maxSpeed * 1000)],
      [25, 'uint16', 0], [26, 'uint16', 1]
    ];
    if (hasEle) sessionFields.push([22, 'uint16', pyRound(ascent)], [23, 'uint16', pyRound(descent)]);
    if (hasHr) sessionFields.push([16, 'uint8', avgHr], [17, 'uint8', maxHr]);
    if (hasCad) sessionFields.push([18, 'uint8', avgCad], [19, 'uint8', maxCad]);
    enc.add(18, sessionFields);

    // --- Activity (34)
    enc.add(34, [
      [253, 'uint32', endTs],
      [0, 'uint32', pyInt(movingTime * 1000)],
      [1, 'uint16', 1], [2, 'enum', 0], [3, 'enum', 26], [4, 'enum', 1],
      [5, 'uint32', endTs]
    ]);

    var fitBytes = enc.toBytes();
    var summary = {
      points: points.length,
      distance_km: pyRoundTo(totalDistance / 1000.0, 2),
      duration_seconds: pyInt(elapsed),
      duration_text: formatDuration(elapsed),
      start_time: formatUtc8(startDt),
      end_time: formatUtc8(endDt),
      elevation_gain: hasEle ? pyRound(ascent) : null,
      elevation_loss: hasEle ? pyRound(descent) : null,
      avg_speed_kmh: pyRoundTo(avgSpeed * 3.6, 1),
      moving_time_seconds: pyInt(movingTime),
      moving_time_text: formatDuration(movingTime),
      paused_time_seconds: pyInt(pausedTime),
      max_speed_kmh: pyRoundTo(maxSpeed * 3.6, 1),
      avg_hr: avgHr,
      max_hr: maxHr,
      avg_cadence: avgCad,
      has_heart_rate: hasHr,
      has_elevation: hasEle,
      file_size: fitBytes.length,
      sport: sport
    };
    return { fitBytes: fitBytes, summary: summary };
  }

  function degToSemicircles(deg) {
    var value = pyRound(deg * SEMICIRCLES_PER_DEGREE);
    return Math.max(-2147483647, Math.min(2147483647, value));
  }

  return {
    convertGpxToFit: convertGpxToFit,
    parseGpx: parseGpx,
    fitCrc: fitCrc,
    pyRound: pyRound,
    parseTime: parseTime,
    SPORT_ENUM: SPORT_ENUM,
    SPORT_DEFAULT_SPEED: SPORT_DEFAULT_SPEED
  };
});
