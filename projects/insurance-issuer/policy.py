import io
import re
from datetime import date, datetime
from decimal import Decimal
from functools import lru_cache
from pathlib import Path
from unicodedata import east_asian_width
from xml.dom import minidom
from zipfile import ZipFile


ROOT = Path(__file__).resolve().parent
TEMPLATE = ROOT / 'template.xlsx'
SHEET = 'xl/worksheets/sheet2.xml'
TEMPLATE_IMAGE = 'xl/media/image1.png'
DEFAULT_REGION = '中华人民共和国境内（不含港澳台）'
SERVICES = (
    ('damage', '机动车损失服务'),
    ('thirdParty', '机动车第三者责任服务'),
    ('driver', '机动车车上人员责任服务—司机'),
    ('passenger', '机动车车上人员责任服务—乘客'),
)
FIELDS = {
    'company': ('服务方（公司名称）', 90), 'phone': ('客服电话', 36),
    'number': ('服务单号', 48), 'paymentTime': ('收费确认时间', 16),
    'confirmationTime': ('投保确认时间', 16), 'owner': ('车辆所有人', 100),
    'holder': ('被服务人', 100), 'identity': ('身份证号 / 组织机构代码', 36),
    'address': ('地址', 180), 'plate': ('车牌号码', 16), 'model': ('厂牌型号', 80),
    'engine': ('发动机号', 36), 'vin': ('VIN 码', 17), 'vehicleType': ('车辆种类', 32),
    'usage': ('使用性质', 24), 'seats': ('核定人数', 3),
    'load': ('核定载质量', 24), 'registered': ('初次登记日期', 10),
    'vehicleAge': ('已使用年限', 16), 'region': ('行驶区域', 120),
    'startsAt': ('服务开始时间', 16), 'endsAt': ('服务结束时间', 16),
    'agreements': ('特别约定', 700), 'notice': ('重要提示', 1000),
}
MONEY = re.compile(r'\d{1,10}(?:\.\d{1,2})?', re.ASCII)
DATE = re.compile(r'\d{4}-\d{2}-\d{2}', re.ASCII)
DATE_TIME = re.compile(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}', re.ASCII)
INVALID_XML = re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]')
EXCEL_ESCAPE = re.compile(r'_x[0-9a-fA-F]{4}_')
MAX_ROW_HEIGHT = 409


class ValidationError(Exception):
    def __init__(self, fields):
        self.fields = fields
        super().__init__('请检查表单中标出的资料。')


def normalize(raw, *, issuing):
    if not isinstance(raw, dict):
        raise ValidationError({'form': '服务单资料格式有误。'})

    fields = dict(FIELDS)
    for key, label in SERVICES:
        fields[f'{key}Limit'] = (f'{label}的责任限额', 13)
        fields[f'{key}Fee'] = (f'{label}的服务费', 13)

    data, errors = {}, {}
    for key, (label, limit) in fields.items():
        value = raw.get(key, '')
        if not isinstance(value, str):
            errors[key] = f'{label}格式有误。'
            value = ''
        value = value.replace('\r\n', '\n').replace('\r', '\n').strip()
        if len(value) > limit:
            errors[key] = f'{label}最多可填 {limit} 字。'
        if INVALID_XML.search(value) or ('\n' in value and key not in ('agreements', 'notice')):
            errors[key] = f'{label}中含有无法写入单据的字符。'
        data[key] = value

    for key in ('plate', 'vin'):
        data[key] = data[key].upper()
    data['region'] = data['region'] or DEFAULT_REGION

    if not issuing:
        if errors:
            raise ValidationError(errors)
        return data

    for key in ('company', 'number', 'owner', 'holder', 'startsAt', 'endsAt'):
        if not data[key]:
            errors[key] = f'请填写{fields[key][0]}。'
    if not data['plate'] and not data['vin']:
        errors['plate'] = '车牌号码和 VIN 码至少填写一项。'
    if data['vin'] and not re.fullmatch(r'[A-HJ-NPR-Z0-9]{17}', data['vin']):
        errors['vin'] = 'VIN 码应为 17 位字母或数字，其中不含 I、O、Q。'
    if data['seats'] and not re.fullmatch(r'[1-9][0-9]{0,2}', data['seats']):
        errors['seats'] = '核定人数应为 1 至 999 的整数。'

    dates = {}
    for key in ('paymentTime', 'confirmationTime', 'registered', 'startsAt', 'endsAt'):
        value = data[key]
        if not value:
            continue
        try:
            if key == 'registered' and DATE.fullmatch(value):
                dates[key] = date.fromisoformat(value)
            elif key != 'registered' and DATE_TIME.fullmatch(value):
                dates[key] = datetime.fromisoformat(value)
            else:
                raise ValueError
        except ValueError:
            errors[key] = f'{fields[key][0]}无效。'
    if 'startsAt' in dates and 'endsAt' in dates and dates['endsAt'] <= dates['startsAt']:
        errors['endsAt'] = '服务结束时间必须晚于开始时间。'
    for key in ('agreements', 'notice'):
        if text_height(data[key], 96) > MAX_ROW_HEIGHT:
            errors[key] = f'{fields[key][0]}行数超出 Excel 模板单行可容纳的范围，请减少换行。'

    has_service = False
    for key, _ in SERVICES:
        amount, fee = f'{key}Limit', f'{key}Fee'
        if not data[amount] and not data[fee]:
            continue
        has_service = True
        for name in (amount, fee):
            if not MONEY.fullmatch(data[name]):
                errors[name] = '请输入有效金额，最多保留两位小数。'
    if not has_service:
        errors['damageLimit'] = '请至少填写一项服务的责任限额和服务费。'
    if errors:
        raise ValidationError(errors)
    return data


def fee_cents(data):
    return sum(int(Decimal(data[f'{key}Fee'] or '0') * 100) for key, _ in SERVICES)


def uppercase_fee(cents):
    digits = '零壹贰叁肆伍陆柒捌玖'

    def section(number):
        parts = []
        zero = False
        for char, unit in zip(f'{number:04}', ('仟', '佰', '拾', '')):
            digit = int(char)
            if digit:
                if zero:
                    parts.append('零')
                parts.append(digits[digit] + unit)
                zero = False
            elif parts:
                zero = True
        return ''.join(parts)

    yuan, fractions = divmod(cents, 100)
    high, rest = divmod(yuan, 100_000_000)
    middle, low = divmod(rest, 10_000)
    result = ''
    for group, unit in ((high, '亿'), (middle, '万'), (low, '')):
        if group:
            if result and (group < 1000 or (not unit and not middle)):
                result += '零'
            result += section(group) + unit
    result = (result or '零') + '元'
    jiao, fen = divmod(fractions, 10)
    if jiao:
        result += digits[jiao] + '角'
    if fen:
        result += ('零' if not jiao and yuan else '') + digits[fen] + '分'
    return result + ('整' if not fractions else '')


def workbook_values(data):
    def minute(key):
        return data[key].replace('T', ' ')

    def period(key):
        value = datetime.fromisoformat(data[key])
        return f'{value.year:04d}年{value.month:02d}月{value.day:02d}日 {value:%H时%M分}'

    total = fee_cents(data)
    values = {
        'A2': f"服务方（公司名称）：{data['company']}    客服电话：{data['phone']}    服务单号：{data['number']}",
        'A3': f"收费确认时间：{minute('paymentTime')}    投保确认时间：{minute('confirmationTime')}    服务单号：{data['number']}",
        'B4': data['owner'], 'B5': data['holder'], 'E5': data['identity'], 'B6': data['address'],
        'C7': data['plate'], 'F7': data['model'], 'C8': data['engine'], 'F8': data['vin'],
        'C9': data['vehicleType'], 'E9': data['usage'], 'G9': int(data['seats']) if data['seats'] else '',
        'C10': data['load'], 'E10': data['registered'], 'G10': data['vehicleAge'], 'C11': data['region'],
        'D18': uppercase_fee(total), 'F18': Decimal(total) / 100,
        'B19': f"{period('startsAt')}  至  {period('endsAt')}",
        'B20': data['agreements'], 'B21': data['notice'],
    }
    for row, (key, _) in enumerate(SERVICES, start=14):
        for column, suffix in (('D', 'Limit'), ('F', 'Fee')):
            value = data[f'{key}{suffix}']
            values[f'{column}{row}'] = Decimal(value) if value else ''
    return values


# Only the worksheet part is patched. The original drawing, styles and print settings stay intact.
@lru_cache(maxsize=1)
def template_bytes():
    return TEMPLATE.read_bytes()


@lru_cache(maxsize=1)
def template_image():
    with ZipFile(io.BytesIO(template_bytes())) as workbook:
        workbook.getinfo(SHEET)
        return workbook.read(TEMPLATE_IMAGE)


def text_height(text, width):
    lines = 0
    for line in text.split('\n'):
        characters = sum(2 if east_asian_width(char) in 'FWA' else 1 for char in line)
        lines += max(1, (characters + width - 1) // width)
    return 11 * lines + 6


def fit_text(row_map, values):
    # Widths in approximate half-width characters at each cell's template font size.
    widths = {
        'A2': 97, 'A3': 97, 'B4': 98, 'B5': 31, 'E5': 43, 'B6': 98,
        'C7': 28, 'F7': 26, 'C8': 28, 'F8': 26, 'C9': 14, 'E9': 15,
        'C10': 14, 'E10': 15, 'G10': 13, 'C11': 68, 'D18': 27,
        'B19': 98, 'B20': 96, 'B21': 96,
    }
    for cell, width in widths.items():
        row = row_map[re.sub(r'[A-Z]+', '', cell)]
        minimum = float(row.getAttribute('ht') or '15')
        height = text_height(values[cell], width)
        if height > minimum:
            row.setAttribute('ht', str(height))
            row.setAttribute('customHeight', 'true')


def create_workbook(data):
    values = workbook_values(data)
    output = io.BytesIO()
    with ZipFile(io.BytesIO(template_bytes())) as source, ZipFile(output, 'w') as archive:
        document = minidom.parseString(source.read(SHEET))
        cells = {cell.getAttribute('r'): cell for cell in document.getElementsByTagName('c')}
        rows = {row.getAttribute('r'): row for row in document.getElementsByTagName('row')}
        document.getElementsByTagName('dimension')[0].setAttribute('ref', 'A1:G22')
        for reference, value in values.items():
            cell = cells[reference]
            while cell.firstChild:
                cell.removeChild(cell.firstChild)
            if isinstance(value, str):
                cell.setAttribute('t', 'inlineStr')
                content = document.createElement('is')
                text = document.createElement('t')
                text.setAttribute('xml:space', 'preserve')
                literal = EXCEL_ESCAPE.sub(lambda match: '_x005F_' + match[0][1:], value)
                text.appendChild(document.createTextNode(literal))
                content.appendChild(text)
            else:
                cell.setAttribute('t', 'n')
                content = document.createElement('v')
                content.appendChild(document.createTextNode(format(value, 'f')))
            cell.appendChild(content)
        fit_text(rows, values)
        for entry in source.infolist():
            content = document.toxml(encoding='UTF-8') if entry.filename == SHEET else source.read(entry)
            archive.writestr(entry, content)
    return output.getvalue()
