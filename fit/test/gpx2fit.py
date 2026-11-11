# -*- coding: utf-8 -*-
"""
GPX -> FIT 转换核心

纯 Python 实现，不依赖 Garmin FitCSVTool.jar / JVM。
按 FIT SDK 协议直接编码二进制 Activity 文件，兼容行者（Xingzhe）、
Strava、Garmin Connect 等平台的轨迹导入。

保留原脚本的核心算法：
  - haversine 大圆距离
  - 经纬度 -> semicircles 定点数
  - Garmin epoch (1989-12-31 00:00:00 UTC) 时间基准
"""

import math
import struct
from datetime import datetime, timezone, timedelta

# Garmin FIT 时间基准点 (1989-12-31 00:00:00 UTC)
GARMIN_EPOCH_OFFSET = 631065600

# 经纬度 -> semicircles 的比例
SEMICIRCLES_PER_DEGREE = (2 ** 31) / 180.0

# FIT 协议版本 / profile 版本
FIT_HEADER_SIZE = 14
FIT_PROTOCOL_VERSION = 0x10
FIT_PROFILE_VERSION = 2140

# ---------------------------------------------------------------- CRC

_CRC_TABLE = (
    0x0000, 0xCC01, 0xD801, 0x1400, 0xF001, 0x3C00, 0x2800, 0xE401,
    0xA001, 0x6C00, 0x7800, 0xB401, 0x5000, 0x9C01, 0x8801, 0x4400,
)


def fit_crc(data, crc=0):
    """Garmin FIT 使用的 CRC-16 校验。"""
    for byte in data:
        tmp = _CRC_TABLE[crc & 0xF]
        crc = (crc >> 4) & 0x0FFF
        crc = crc ^ tmp ^ _CRC_TABLE[byte & 0xF]
        tmp = _CRC_TABLE[crc & 0xF]
        crc = (crc >> 4) & 0x0FFF
        crc = crc ^ tmp ^ _CRC_TABLE[(byte >> 4) & 0xF]
    return crc & 0xFFFF


# ---------------------------------------------------------------- 基础类型

# name: (base_type_code, size, invalid_value)
_BASE_TYPES = {
    'enum':    (0x00, 1, 0xFF),
    'sint8':   (0x01, 1, 0x7F),
    'uint8':   (0x02, 1, 0xFF),
    'sint16':  (0x83, 2, 0x7FFF),
    'uint16':  (0x84, 2, 0xFFFF),
    'sint32':  (0x85, 4, 0x7FFFFFFF),
    'uint32':  (0x86, 4, 0xFFFFFFFF),
    'string':  (0x07, 1, 0x00),
    'float32': (0x88, 4, None),
    'uint8z':  (0x8A, 1, 0x00),
    'uint16z': (0x8B, 2, 0x00),
    'uint32z': (0x8C, 4, 0x00),
}

_STRUCT_FMT = {
    'enum': 'B', 'sint8': 'b', 'uint8': 'B',
    'sint16': 'h', 'uint16': 'H',
    'sint32': 'i', 'uint32': 'I',
    'uint8z': 'B', 'uint16z': 'H', 'uint32z': 'I',
    'float32': 'f',
}

_RANGES = {
    'enum': (0, 0xFE), 'uint8': (0, 0xFE), 'uint8z': (1, 0xFE),
    'sint8': (-128, 127),
    'uint16': (0, 0xFFFE), 'uint16z': (1, 0xFFFE), 'sint16': (-32768, 32767),
    'uint32': (0, 0xFFFFFFFE), 'uint32z': (1, 0xFFFFFFFE),
    'sint32': (-2147483648, 2147483647),
}


def deg_to_semicircles(deg):
    """度数 -> 32 位 semicircles 整数（FIT 的经纬度存储格式）。"""
    value = int(round(deg * SEMICIRCLES_PER_DEGREE))
    return max(-2147483647, min(2147483647, value))


def datetime_to_fit_timestamp(dt):
    """UTC datetime -> 相对 Garmin Epoch 的秒数。"""
    return int(dt.timestamp()) - GARMIN_EPOCH_OFFSET


def _pack(typ, value):
    """把 Python 值编码成 FIT 字段字节；None 表示无效值。"""
    code, size, invalid = _BASE_TYPES[typ]
    if typ == 'string':
        raise ValueError('string 字段暂不支持')
    if value is None:
        return struct.pack('<' + _STRUCT_FMT[typ], invalid)
    lo, hi = _RANGES[typ]
    try:
        v = int(round(value))
    except (TypeError, ValueError):
        return struct.pack('<' + _STRUCT_FMT[typ], invalid)
    v = max(lo, min(hi, v))
    return struct.pack('<' + _STRUCT_FMT[typ], v)


class FitEncoder:
    """极简 FIT 编码器：按定义消息 + 数据消息流式写入。"""

    def __init__(self):
        self.body = bytearray()
        self._signatures = {}
        self._next_local = 0

    def add(self, global_num, fields):
        """fields: [(field_num, base_type, value), ...] 顺序即写入顺序。"""
        signature = (global_num, tuple((f[0], f[1]) for f in fields))
        local = self._signatures.get(signature)
        if local is None:
            if self._next_local > 15:
                raise ValueError('local message type 数量超限')
            local = self._next_local
            self._next_local += 1
            self._signatures[signature] = local
            self._write_definition(local, global_num, fields)
        chunk = bytearray([local])
        for _, typ, value in fields:
            chunk += _pack(typ, value)
        self.body += chunk

    def _write_definition(self, local, global_num, fields):
        chunk = bytearray([0x40 | local, 0x00, 0x00])  # 定义消息 + 保留位 + 小端
        chunk += struct.pack('<H', global_num)
        chunk.append(len(fields))
        for num, typ, _ in fields:
            code, size, _ = _BASE_TYPES[typ]
            chunk += bytes([num, size, code])
        self.body += chunk

    def to_bytes(self):
        header = bytearray([FIT_HEADER_SIZE, FIT_PROTOCOL_VERSION])
        header += struct.pack('<H', FIT_PROFILE_VERSION)
        header += struct.pack('<I', len(self.body))
        header += b'.FIT'
        header += struct.pack('<H', fit_crc(bytes(header[:12])))
        return bytes(header) + bytes(self.body) + struct.pack('<H', fit_crc(bytes(header) + bytes(self.body)))


# ---------------------------------------------------------------- GPX 解析

def _local_name(tag):
    return tag.rsplit('}', 1)[-1].lower()


def _parse_time(text):
    if not text:
        return None
    s = text.strip()
    if s.endswith('Z') or s.endswith('z'):
        s = s[:-1] + '+00:00'
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        for fmt in ('%Y-%m-%dT%H:%M:%S', '%Y-%m-%d %H:%M:%S', '%Y/%m/%d %H:%M:%S'):
            try:
                dt = datetime.strptime(text.strip(), fmt)
                break
            except ValueError:
                dt = None
        if dt is None:
            return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _walk_values(elem, wanted, out):
    """在 extensions 里递归找 hr / cad / atemp 等字段。"""
    for child in elem:
        name = _local_name(child.tag)
        if name in wanted:
            try:
                out[name] = float(child.text)
            except (TypeError, ValueError):
                pass
        _walk_values(child, wanted, out)


def parse_gpx(data):
    """解析 GPX（1.0 / 1.1 / 任意命名空间），返回原始点列表。"""
    if isinstance(data, str):
        data = data.encode('utf-8')
    import xml.etree.ElementTree as ET

    try:
        root = ET.fromstring(data)
    except ET.ParseError as exc:
        raise ValueError('GPX 文件格式有误，无法解析：%s' % exc)

    track, route = [], []
    for elem in root.iter():
        name = _local_name(elem.tag)
        if name not in ('trkpt', 'rtept'):
            continue
        try:
            lat = float(elem.get('lat'))
            lon = float(elem.get('lon'))
        except (TypeError, ValueError):
            continue
        if not (-90 <= lat <= 90) or not (-180 <= lon <= 180):
            continue

        ele = None
        tm = None
        meta = {}
        for child in elem:
            cname = _local_name(child.tag)
            if cname == 'ele':
                try:
                    ele = float(child.text)
                except (TypeError, ValueError):
                    pass
            elif cname == 'time':
                tm = _parse_time(child.text)
            elif cname == 'extensions':
                _walk_values(child, {'hr', 'cad', 'atemp', 'heartrate', 'cadence'}, meta)

        hr = meta.get('hr', meta.get('heartrate'))
        cad = meta.get('cad', meta.get('cadence'))
        if hr is not None and not (30 <= hr <= 250):
            hr = None
        if cad is not None and not (0 <= cad <= 255):
            cad = None

        point = {'lat': lat, 'lon': lon, 'ele': ele, 'time': tm, 'hr': hr, 'cad': cad}
        (track if name == 'trkpt' else route).append(point)

    points = track or route
    if not points:
        raise ValueError('没有在文件里找到轨迹点（trkpt / rtept），请确认这是 GPS 轨迹 GPX。')
    return points


# ---------------------------------------------------------------- 几何计算

def haversine_distance(coord1, coord2):
    """两点经纬度之间的地表大圆距离（米）。"""
    lat1, lon1 = math.radians(coord1[0]), math.radians(coord1[1])
    lat2, lon2 = math.radians(coord2[0]), math.radians(coord2[1])
    dlat = lat2 - lat1
    dlon = lon2 - lon1
    a = math.sin(dlat / 2.0) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin(dlon / 2.0) ** 2
    c = 2.0 * math.atan2(math.sqrt(a), math.sqrt(1.0 - a))
    return 6371000.0 * c


SPORT_ENUM = {
    'cycling': 2,
    'running': 1,
    'hiking': 17,
    'walking': 11,
    'swimming': 5,
    'generic': 0,
}

SPORT_DEFAULT_SPEED = {
    'cycling': 20.0,
    'running': 10.0,
    'hiking': 4.5,
    'walking': 4.5,
    'swimming': 2.5,
    'generic': 12.0,
}


def _clean_points(points):
    """去掉坐标重复的点和明显异常点。"""
    cleaned = []
    for p in points:
        if cleaned:
            prev = cleaned[-1]
            if abs(prev['lat'] - p['lat']) < 1e-9 and abs(prev['lon'] - p['lon']) < 1e-9:
                # 完全重合的坐标：保留最后一次的有效时间/心率，避免丢掉暂停信息
                if p['time'] and not prev['time']:
                    prev['time'] = p['time']
                if p['hr'] is not None:
                    prev['hr'] = p['hr']
                if p['ele'] is not None and prev['ele'] is None:
                    prev['ele'] = p['ele']
                continue
        cleaned.append(p)
    return cleaned


def _fill_and_normalize_time(points, distances, fallback_speed_kmh, start_time):
    """补全缺失时间戳，保证严格单调递增。"""
    speed_ms = max(0.5, fallback_speed_kmh * 1000.0 / 3600.0)
    known = [i for i, p in enumerate(points) if p['time'] is not None]

    if not known:
        total = sum(distances) / speed_ms
        start = start_time or (datetime.now(timezone.utc).replace(microsecond=0) - timedelta(seconds=total))
        t = start
        for i, p in enumerate(points):
            if i > 0:
                t = t + timedelta(seconds=distances[i] / speed_ms)
            p['time'] = t
    else:
        # 两端按平均速度外推，中间线性插值
        first, last = known[0], known[-1]
        for i in range(first - 1, -1, -1):
            gap = distances[i + 1] / speed_ms
            points[i]['time'] = points[i + 1]['time'] - timedelta(seconds=max(gap, 0.01))
        for i in range(last + 1, len(points)):
            gap = distances[i] / speed_ms
            points[i]['time'] = points[i - 1]['time'] + timedelta(seconds=max(gap, 0.01))
        for a, b in zip(known, known[1:]):
            if b - a <= 1:
                continue
            seg_dist = sum(distances[a:b])
            span = (points[b]['time'] - points[a]['time']).total_seconds()
            if span <= 0:
                span = max(seg_dist / speed_ms, 1.0)
            acc = 0.0
            for i in range(a + 1, b):
                acc += distances[i]
                ratio = acc / seg_dist if seg_dist > 0 else (i - a) / float(b - a)
                points[i]['time'] = points[a]['time'] + timedelta(seconds=span * ratio)

    # 单调性修正
    for i in range(1, len(points)):
        if points[i]['time'] <= points[i - 1]['time']:
            points[i]['time'] = points[i - 1]['time'] + timedelta(seconds=1)


def _thin(points, thinning_meters, max_points):
    """按最小间距抽稀，并按上限等距二次抽稀。"""
    if thinning_meters and thinning_meters > 0:
        kept = [points[0]]
        acc = 0.0
        for i in range(1, len(points)):
            acc += haversine_distance(
                (points[i - 1]['lat'], points[i - 1]['lon']),
                (points[i]['lat'], points[i]['lon']))
            if acc >= thinning_meters or i == len(points) - 1:
                kept.append(points[i])
                acc = 0.0
        points = kept

    if len(points) > max_points:
        step = len(points) / float(max_points)
        picked = [points[int(round(i * step))] for i in range(max_points - 1)]
        picked.append(points[-1])
        # 去重（round 可能撞点）
        dedup, seen = [], set()
        for p in picked:
            key = id(p)
            if key not in seen:
                seen.add(key)
                dedup.append(p)
        points = dedup
    return points


# ---------------------------------------------------------------- 主流程

def convert_gpx_to_fit(gpx_data, sport='cycling', fallback_speed_kmh=None,
                       start_time=None, thinning_meters=0.0, max_points=50000):
    """把 GPX 字节转换成 FIT 字节，同时返回摘要信息。"""
    points = _clean_points(parse_gpx(gpx_data))

    if fallback_speed_kmh is None:
        fallback_speed_kmh = SPORT_DEFAULT_SPEED.get(sport, 12.0)
    fallback_speed_kmh = float(fallback_speed_kmh or 12.0)

    distances = [0.0]
    for i in range(1, len(points)):
        distances.append(haversine_distance(
            (points[i - 1]['lat'], points[i - 1]['lon']),
            (points[i]['lat'], points[i]['lon'])))

    _fill_and_normalize_time(points, distances, fallback_speed_kmh, start_time)
    points = _thin(points, thinning_meters, max_points)
    if len(points) < 2:
        raise ValueError('有效轨迹点太少，无法生成 FIT 文件。')

    # 重新计算抽稀后的距离
    distances = [0.0]
    for i in range(1, len(points)):
        distances.append(haversine_distance(
            (points[i - 1]['lat'], points[i - 1]['lon']),
            (points[i]['lat'], points[i]['lon'])))
    cum = [0.0]
    for d in distances[1:]:
        cum.append(cum[-1] + d)
    total_distance = cum[-1]

    # 速度：相邻点瞬时速度 + 3 点平滑
    raw_speed = [0.0] * len(points)
    for i in range(1, len(points)):
        dt = (points[i]['time'] - points[i - 1]['time']).total_seconds()
        raw_speed[i] = distances[i] / dt if dt > 0 else 0.0
    raw_speed[0] = raw_speed[1] if len(raw_speed) > 1 else 0.0
    speeds = []
    for i in range(len(points)):
        window = raw_speed[max(0, i - 1): min(len(points), i + 2)]
        v = sum(window) / len(window)
        speeds.append(max(0.0, min(30.0, v)))

    # 海拔：超过一半的点有 ele 才写入，缺失用前值补齐
    has_ele = sum(1 for p in points if p['ele'] is not None) >= len(points) * 0.5
    ascent = descent = 0.0
    if has_ele:
        last_ele = None
        for p in points:
            if p['ele'] is None:
                p['ele'] = last_ele
            else:
                last_ele = p['ele']
        if last_ele is None:
            has_ele = False
    if has_ele:
        base = next((p['ele'] for p in points if p['ele'] is not None), 0.0)
        for p in points:
            if p['ele'] is None:
                p['ele'] = base
        smoothed = []
        for i in range(len(points)):
            window = [points[j]['ele'] for j in range(max(0, i - 2), min(len(points), i + 3))]
            smoothed.append(sum(window) / len(window))
        prev = smoothed[0]
        for e in smoothed[1:]:
            diff = e - prev
            if diff > 0:
                ascent += diff
            else:
                descent -= diff
            prev = e

    hrs = [p['hr'] for p in points if p['hr'] is not None]
    cads = [p['cad'] for p in points if p['cad'] is not None]
    has_hr = len(hrs) >= len(points) * 0.5
    has_cad = len(cads) >= len(points) * 0.5

    start_dt = points[0]['time']
    end_dt = points[-1]['time']
    elapsed = max(1.0, (end_dt - start_dt).total_seconds())

    # 移动判定：净位移速度 = 窗口内首尾点的直线距离 / 时长。
    # GPS 静止漂移来回摆动、净位移接近 0，而真实移动净位移显著，
    # 因此比瞬时速度阈值更能区分“在动”与“原地没动”。
    NET_WINDOW = 2          # 前后各 2 个点
    MOVING_THRESHOLD_MS = 0.5  # m/s，约 1.8 km/h
    net_speeds = [0.0] * len(points)
    for i in range(len(points)):
        a = max(0, i - NET_WINDOW)
        b = min(len(points) - 1, i + NET_WINDOW)
        if b > a:
            straight = haversine_distance(
                (points[a]['lat'], points[a]['lon']),
                (points[b]['lat'], points[b]['lon']))
            dt = (points[b]['time'] - points[a]['time']).total_seconds()
            net_speeds[i] = straight / dt if dt > 0 else 0.0

    # 移动时间：只有判定为移动的时段才计入，静止（红灯、休息、补给）不计时
    moving_time = 0.0
    for i in range(1, len(points)):
        dt = (points[i]['time'] - points[i - 1]['time']).total_seconds()
        if net_speeds[i] >= MOVING_THRESHOLD_MS:
            moving_time += dt
    # 保护：全程几乎静止时回退为总时长，避免除零和均速爆炸
    if moving_time < 5.0:
        moving_time = elapsed
    moving_time = min(moving_time, elapsed)
    paused_time = max(0.0, elapsed - moving_time)

    # 均速 = 移动均速（分母是移动时间，不含静止）
    avg_speed = total_distance / moving_time
    max_speed = max(speeds) if speeds else 0.0
    avg_hr = int(round(sum(hrs) / len(hrs))) if hrs else None
    max_hr = int(max(hrs)) if hrs else None
    avg_cad = int(round(sum(cads) / len(cads))) if cads else None
    max_cad = int(max(cads)) if cads else None

    start_ts = datetime_to_fit_timestamp(start_dt)
    end_ts = datetime_to_fit_timestamp(end_dt)
    sport_id = SPORT_ENUM.get(sport, 0)

    # 检测连续静止段（>= 10 秒），生成 timer 暂停标记：
    # 让解析端（行者 App / Garmin 等）能按 FIT 协议语义正确识别暂停区间
    MIN_PAUSE_SECONDS = 10.0
    pause_marks = []  # (record_index, 'stop'|'start', datetime)
    idx = 1
    n_pts = len(points)
    while idx < n_pts:
        if net_speeds[idx] < MOVING_THRESHOLD_MS:
            j = idx
            while j < n_pts and net_speeds[j] < MOVING_THRESHOLD_MS:
                j += 1
            if (points[j - 1]['time'] - points[idx - 1]['time']).total_seconds() >= MIN_PAUSE_SECONDS:
                pause_marks.append((idx, 'stop', points[idx - 1]['time']))
                pause_marks.append((j, 'start', points[min(j, n_pts - 1)]['time']))
            idx = j
        else:
            idx += 1

    enc = FitEncoder()

    # --- File Id (0)
    enc.add(0, [
        (0, 'enum', 4),          # type: activity
        (1, 'uint16', 1),        # manufacturer: Garmin
        (2, 'uint16', 0),        # product
        (3, 'uint32z', 0x1A2B3C4D),  # serial_number
        (4, 'uint32', start_ts),     # time_created
    ])

    marks_at = {}
    for _idx, _kind, _ts in pause_marks:
        marks_at.setdefault(_idx, []).append((_kind, _ts))

    def _timer_event(kind, ts_dt):
        enc.add(21, [
            (253, 'uint32', datetime_to_fit_timestamp(ts_dt)),
            (0, 'enum', 0),                              # event: timer
            (1, 'enum', 1 if kind == 'stop' else 0),     # event_type: stop / start
        ])

    # --- Record (20)
    for i, p in enumerate(points):
        for _kind, _ts in marks_at.get(i, []):
            _timer_event(_kind, _ts)
        fields = [
            (253, 'uint32', datetime_to_fit_timestamp(p['time'])),
            (0, 'sint32', deg_to_semicircles(p['lat'])),
            (1, 'sint32', deg_to_semicircles(p['lon'])),
        ]
        if has_ele:
            fields.append((2, 'uint16', int(round((p['ele'] + 500.0) * 5.0))))
        if has_hr:
            fields.append((3, 'uint8', p['hr'] if p['hr'] is not None else None))
        if has_cad:
            fields.append((4, 'uint8', p['cad'] if p['cad'] is not None else None))
        fields.append((5, 'uint32', int(round(cum[i] * 100.0))))
        fields.append((6, 'uint16', int(round(speeds[i] * 1000.0))))
        enc.add(20, fields)
    for _kind, _ts in marks_at.get(len(points), []):
        _timer_event(_kind, _ts)

    # --- Lap (19)
    lap_fields = [
        (253, 'uint32', end_ts),
        (0, 'enum', 9),          # event: lap
        (1, 'enum', 1),          # event_type: stop
        (2, 'uint32', start_ts),
        (3, 'sint32', deg_to_semicircles(points[0]['lat'])),
        (4, 'sint32', deg_to_semicircles(points[0]['lon'])),
        (5, 'sint32', deg_to_semicircles(points[-1]['lat'])),
        (6, 'sint32', deg_to_semicircles(points[-1]['lon'])),
        (7, 'uint32', int(elapsed * 1000)),        # total_elapsed_time：含静止总时长
        (8, 'uint32', int(moving_time * 1000)),    # total_timer_time：扣除暂停的计时时间
        (9, 'uint32', int(round(total_distance * 100))),
    ]
    if has_ele:
        lap_fields += [(21, 'uint16', int(round(ascent))), (22, 'uint16', int(round(descent)))]
    lap_fields += [
        (13, 'uint16', int(round(avg_speed * 1000))),
        (14, 'uint16', int(round(max_speed * 1000))),
    ]
    if has_hr:
        lap_fields += [(15, 'uint8', avg_hr), (16, 'uint8', max_hr)]
    if has_cad:
        lap_fields += [(17, 'uint8', avg_cad), (18, 'uint8', max_cad)]
    enc.add(19, lap_fields)

    # --- Session (18)
    session_fields = [
        (253, 'uint32', end_ts),
        (0, 'enum', 8),          # event: session
        (1, 'enum', 1),          # event_type: stop
        (2, 'uint32', start_ts),
        (3, 'sint32', deg_to_semicircles(points[0]['lat'])),
        (4, 'sint32', deg_to_semicircles(points[0]['lon'])),
        (5, 'enum', sport_id),
        (6, 'enum', 0),          # sub_sport: generic
        (7, 'uint32', int(elapsed * 1000)),        # total_elapsed_time：含静止总时长
        (8, 'uint32', int(moving_time * 1000)),    # total_timer_time：扣除暂停的计时时间
        (9, 'uint32', int(round(total_distance * 100))),
        (14, 'uint16', int(round(avg_speed * 1000))),
        (15, 'uint16', int(round(max_speed * 1000))),
        (25, 'uint16', 0),
        (26, 'uint16', 1),
    ]
    if has_ele:
        session_fields += [(22, 'uint16', int(round(ascent))), (23, 'uint16', int(round(descent)))]
    if has_hr:
        session_fields += [(16, 'uint8', avg_hr), (17, 'uint8', max_hr)]
    if has_cad:
        session_fields += [(18, 'uint8', avg_cad), (19, 'uint8', max_cad)]
    enc.add(18, session_fields)

    # --- Activity (34)
    enc.add(34, [
        (253, 'uint32', end_ts),
        (0, 'uint32', int(moving_time * 1000)),    # total_timer_time：扣除暂停的计时时间
        (1, 'uint16', 1),
        (2, 'enum', 0),          # type: manual
        (3, 'enum', 26),         # event: activity
        (4, 'enum', 1),          # event_type: stop
        (5, 'uint32', end_ts),   # local_timestamp
    ])

    fit_bytes = enc.to_bytes()

    summary = {
        'points': len(points),
        'distance_km': round(total_distance / 1000.0, 2),
        'duration_seconds': int(elapsed),
        'duration_text': _format_duration(elapsed),
        'start_time': start_dt.astimezone(timezone(timedelta(hours=8))).strftime('%Y-%m-%d %H:%M:%S'),
        'end_time': end_dt.astimezone(timezone(timedelta(hours=8))).strftime('%Y-%m-%d %H:%M:%S'),
        'elevation_gain': int(round(ascent)) if has_ele else None,
        'elevation_loss': int(round(descent)) if has_ele else None,
        'avg_speed_kmh': round(avg_speed * 3.6, 1),
        'moving_time_seconds': int(moving_time),
        'moving_time_text': _format_duration(moving_time),
        'paused_time_seconds': int(paused_time),
        'max_speed_kmh': round(max_speed * 3.6, 1),
        'avg_hr': avg_hr,
        'max_hr': max_hr,
        'avg_cadence': avg_cad,
        'has_heart_rate': has_hr,
        'has_elevation': has_ele,
        'file_size': len(fit_bytes),
        'sport': sport,
    }
    return fit_bytes, summary


def _format_duration(seconds):
    seconds = int(round(seconds))
    h, rem = divmod(seconds, 3600)
    m, s = divmod(rem, 60)
    if h:
        return '%d小时%02d分%02d秒' % (h, m, s)
    return '%d分%02d秒' % (m, s)
