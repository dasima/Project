import java.text.Normalizer;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;

final class AdmissionsCsv {
    private static final List<String> COLUMNS = List.of("年份", "省份", "科类", "院校", "专业组", "最低分", "最低位次");
    private static final List<List<String>> ALIASES = List.of(
            List.of("年份", "年", "招生年份"), List.of("省份", "省", "招生省份"), List.of("科类", "首选科目", "选科"),
            List.of("院校", "院校名称", "学校"), List.of("专业组", "专业组代码", "院校专业组"),
            List.of("最低分", "录取最低分", "投档分", "分数"), List.of("最低位次", "位次", "最低排名"));
    private static final Set<String> PROVINCES = Set.of("北京", "天津", "河北", "山西", "内蒙古", "辽宁", "吉林", "黑龙江",
            "上海", "江苏", "浙江", "安徽", "福建", "江西", "山东", "河南", "湖北", "湖南", "广东", "广西", "海南",
            "重庆", "四川", "贵州", "云南", "西藏", "陕西", "甘肃", "青海", "宁夏", "新疆");

    static Map<String, ?> clean(String csv) {
        if (csv.isBlank()) throw new IllegalArgumentException("请粘贴或选择 CSV 内容。");
        List<List<String>> rows = read(csv.replaceFirst("^\uFEFF", ""));
        if (rows.size() < 2 || rows.size() > 5_001) throw new IllegalArgumentException("CSV 须包含表头及 1 至 5000 条数据。");

        List<String> header = rows.get(0).stream().map(value -> normalize(value).replaceAll("\\s+", "")).collect(Collectors.toList());
        List<Integer> positions = new ArrayList<>();
        for (int i = 0; i < COLUMNS.size(); i++) {
            int position = -1;
            for (int column = 0; column < header.size(); column++) {
                if (!ALIASES.get(i).contains(header.get(column))) continue;
                if (position >= 0) throw new IllegalArgumentException("表头有重复字段「" + COLUMNS.get(i) + "」。");
                position = column;
            }
            if (position < 0) throw new IllegalArgumentException("表头缺少「" + COLUMNS.get(i) + "」。");
            positions.add(position);
        }

        Map<List<String>, List<Row>> groups = new LinkedHashMap<>();
        List<Map<String, ?>> issues = new ArrayList<>();
        for (int i = 1; i < rows.size(); i++) {
            List<String> raw = rows.get(i);
            try {
                if (raw.size() != header.size()) throw new IllegalArgumentException("列数与表头不一致。");
                List<String> columns = positions.stream().map(index -> normalize(raw.get(index))).collect(Collectors.toList());
                List<String> cleaned = validate(columns);
                List<String> key = cleaned.subList(0, 5);
                groups.computeIfAbsent(key, unused -> new ArrayList<>()).add(new Row(i, cleaned));
            } catch (IllegalArgumentException error) {
                issues.add(Map.of("row", i, "message", error.getMessage(), "raw", raw));
            }
        }

        List<List<String>> valid = new ArrayList<>();
        int duplicates = 0;
        for (List<Row> group : groups.values()) {
            Row first = group.get(0);
            boolean conflict = group.stream().anyMatch(row -> !row.values.equals(first.values));
            if (conflict) {
                for (Row row : group) issues.add(Map.of("row", row.index, "message", "同一招生记录的分数或位次冲突。", "raw", rows.get(row.index)));
            } else {
                valid.add(first.values);
                duplicates += group.size() - 1;
            }
        }
        issues.sort(java.util.Comparator.comparingInt(issue -> (Integer) issue.get("row")));
        return Map.of("columns", COLUMNS, "total", rows.size() - 1, "valid", valid, "duplicates", duplicates, "issues", issues);
    }

    private static List<String> validate(List<String> row) {
        int year = Guidance.integer(row.get(0).replaceFirst("年$", ""), 2000, 2100, "年份");
        String province = row.get(1).replaceFirst("(壮族自治区|回族自治区|维吾尔自治区|自治区|省|市)$", "");
        if (!PROVINCES.contains(province)) throw new IllegalArgumentException("省份无法识别，请核对省份名称。");
        String track = Map.of("物理", "物理类", "历史", "历史类", "理工", "理科", "文史", "文科")
                .getOrDefault(row.get(2), row.get(2));
        if (!Set.of("物理类", "历史类", "综合", "文科", "理科").contains(track))
            throw new IllegalArgumentException("科类无法识别，请核对科类名称。");
        if (row.get(3).isBlank()) throw new IllegalArgumentException("缺少院校名称。");
        if (!row.get(4).matches("[0-9A-Za-z]{1,16}")) throw new IllegalArgumentException("专业组须为 1 至 16 位数字或字母。");
        int score = Guidance.integer(row.get(5).replaceFirst("分$", ""), 0, 750, "最低分");
        String rankText = row.get(6).replaceFirst("名$", "").strip();
        if (rankText.matches("[0-9]{1,3}(,[0-9]{3})+")) rankText = rankText.replace(",", "");
        int rank = Guidance.integer(rankText, 1, 2_000_000, "最低位次");
        return List.of(String.valueOf(year), province, track, row.get(3), row.get(4), String.valueOf(score), String.valueOf(rank));
    }

    private static String normalize(String text) {
        return Normalizer.normalize(text, Normalizer.Form.NFKC).strip();
    }

    private static List<List<String>> read(String csv) {
        int firstBreak = csv.indexOf('\n');
        String header = firstBreak < 0 ? csv : csv.substring(0, firstBreak);
        char separator = header.indexOf('\t') >= 0 ? '\t' : ',';
        List<List<String>> rows = new ArrayList<>();
        List<String> row = new ArrayList<>();
        StringBuilder cell = new StringBuilder();
        boolean quoted = false;
        boolean closed = false;
        for (int i = 0; i < csv.length(); i++) {
            char character = csv.charAt(i);
            if (quoted) {
                if (character != '"') cell.append(character);
                else if (i + 1 < csv.length() && csv.charAt(i + 1) == '"') {
                    cell.append('"');
                    i++;
                } else {
                    quoted = false;
                    closed = true;
                }
            } else if (character == separator || character == '\n' || character == '\r') {
                row.add(cell.toString());
                cell.setLength(0);
                closed = false;
                if (character != separator) {
                    if (character == '\r' && i + 1 < csv.length() && csv.charAt(i + 1) == '\n') i++;
                    if (row.size() > 1 || !row.get(0).isBlank()) rows.add(row);
                    row = new ArrayList<>();
                }
            } else if (character == '"' && cell.length() == 0 && !closed) {
                quoted = true;
            } else if (character == '"' || closed) {
                throw new IllegalArgumentException("CSV 引号格式有误，请检查原始文件。");
            } else {
                cell.append(character);
            }
        }
        if (quoted) throw new IllegalArgumentException("CSV 存在未闭合的引号。");
        row.add(cell.toString());
        if (row.size() > 1 || !row.get(0).isBlank()) rows.add(row);
        return rows;
    }

    private static final class Row {
        final int index;
        final List<String> values;

        Row(int index, List<String> values) {
            this.index = index;
            this.values = values;
        }
    }
}
