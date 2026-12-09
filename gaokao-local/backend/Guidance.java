import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;

final class Guidance {
    private static final Map<String, Double> PROVINCES = Map.of("江苏", 1.0, "广东", 1.34, "湖北", 0.82);
    private static final int[] SCORES = {0, 300, 400, 500, 550, 580, 610, 630, 650, 680, 750};
    private static final int[] RANKS = {310_000, 290_000, 225_000, 138_000, 77_000, 35_000, 13_500, 7_800, 3_500, 580, 1};
    private static final List<String> LEVELS = List.of("冲刺", "稳妥", "保底");
    private static final List<School> SCHOOLS = List.of(
            new School("明川大学", "明川", "综合类", 10_800, "数学 / 经济学 / 中文"),
            new School("东岭理工大学", "东岭", "理工类", 11_500, "计算机 / 电子信息"),
            new School("海岚大学", "海岚", "综合类", 12_000, "管理学 / 统计学 / 外语"),
            new School("云桥师范大学", "云桥", "师范类", 12_900, "教育学 / 心理学"),
            new School("江汀科技大学", "江汀", "理工类", 13_600, "自动化 / 应用统计"),
            new School("松原财经大学", "松原", "财经类", 14_100, "金融学 / 会计学"),
            new School("南屿大学", "南屿", "综合类", 16_200, "法学 / 公共管理"),
            new School("青浦工程学院", "青浦", "理工类", 17_800, "土木 / 软件工程"),
            new School("岭江学院", "岭江", "综合类", 19_500, "新闻传播 / 设计学"));

    private static final String[] THEMES = {"分析研究", "技术实践", "创意表达", "沟通协作"};
    private static final List<List<String>> MAJORS = List.of(
            List.of("统计学", "经济学", "数学与应用数学"),
            List.of("计算机科学与技术", "自动化", "电子信息工程"),
            List.of("数字媒体艺术", "新闻传播学", "视觉传达设计"),
            List.of("教育学", "心理学", "社会工作"));
    private static final List<String> ACTIVITIES = List.of(
            "选一个感兴趣的公共议题，收集数据并用一张图解释你的结论。",
            "跟着入门教程写一个小程序，或动手组装一个简单的传感器项目。",
            "选一个校园主题，尝试用海报或短视频讲好一个故事。",
            "和同学组织一次小组活动，记录你在倾听、协调和表达中的体验。");

    static Map<String, ?> predict(Map<String, String> input) {
        String province = input.getOrDefault("province", "");
        String track = input.getOrDefault("track", "");
        if (!PROVINCES.containsKey(province)) throw new IllegalArgumentException("请选择受支持的高考省份。");
        if (!track.equals("物理类") && !track.equals("历史类")) throw new IllegalArgumentException("请选择科类。");
        int score = integer(input.get("score"), 0, 750, "高考总分");
        double scale = PROVINCES.get(province) * (track.equals("历史类") ? 0.42 : 1.0);
        int estimate = Math.max(1, (int) Math.round(interpolatedRank(score) * scale));
        boolean supplied = !input.getOrDefault("rank", "").isBlank();
        int rank = supplied ? integer(input.get("rank"), 1, (int) Math.ceil(RANKS[0] * scale), "全省位次") : estimate;
        int[] counts = new int[LEVELS.size()];
        List<Map<String, ?>> schools = new ArrayList<>();
        for (School school : SCHOOLS) {
            int baseline = (int) Math.round(school.rank * scale);
            List<Integer> history = List.of((int) Math.round(baseline * 0.94), (int) Math.round(baseline * 1.08), baseline);
            double difference = (baseline - rank) / (double) rank;
            // Candidates outside the demo shortlist's reach range see those schools as unmatched.
            int level = difference < -0.30 ? -1 : difference < -0.07 ? 0 : difference < 0.13 ? 1 : 2;
            if (level < 0) continue;
            counts[level]++;
            schools.add(Map.of("name", school.name, "city", school.city, "type", school.type,
                    "majors", track.equals("历史类") ? "公共管理 / 语言文化" : school.majors,
                    "history", history, "level", LEVELS.get(level), "color", List.of("reach", "match", "safe").get(level)));
        }
        return Map.of("province", province, "track", track, "score", score, "rank", rank, "estimated", !supplied,
                "counts", List.of(counts[0], counts[1], counts[2]), "schools", schools);
    }

    static Map<String, ?> assess(Map<String, String> input) {
        List<Map<String, ?>> dimensions = new ArrayList<>();
        int[] totals = new int[THEMES.length];
        for (int i = 0; i < 8; i++) totals[i % THEMES.length] += integer(input.get("q" + i), 1, 5, "第 " + (i + 1) + " 题");
        List<Integer> order = new ArrayList<>(List.of(0, 1, 2, 3));
        order.sort(Comparator.comparingInt((Integer index) -> totals[index]).reversed());
        for (int index : order) dimensions.add(Map.of("name", THEMES[index], "score", totals[index] * 10));
        int strongest = order.get(0);
        String priority = input.getOrDefault("priority", "");
        Map<String, String> priorities = Map.of(
                "interest", "先查阅推荐专业的必修课程和培养方案，挑出你最想体验的一门课。",
                "career", "对比推荐专业的典型职业方向和入门岗位，了解日常工作内容。",
                "city", "先圈定愿意就读的城市，再从当地院校的招生专业里筛选对应方向。");
        if (!priorities.containsKey(priority)) throw new IllegalArgumentException("请选择你更看重的因素。");
        boolean tied = totals[strongest] == totals[order.get(1)];
        return Map.of("title", tied ? "多方向探索" : THEMES[strongest] + "型",
                "summary", tied ? "你在多个方向上的兴趣得分并列。可以各做一次短体验，再比较投入感和好奇心。"
                                : "你的回答显示，你对「" + THEMES[strongest] + "」相关活动的兴趣较强。可以结合课程内容进一步验证。",
                "dimensions", dimensions,
                "majors", tied ? List.of(MAJORS.get(strongest).get(0), MAJORS.get(order.get(1)).get(0)) : MAJORS.get(strongest),
                "actions", List.of(ACTIVITIES.get(strongest), tied ? ACTIVITIES.get(order.get(1)) : priorities.get(priority), priorities.get(priority))
                    .stream().distinct().collect(java.util.stream.Collectors.toList()));
    }

    static int integer(String value, int min, int max, String label) {
        try {
            int number = Integer.parseInt(value);
            if (number >= min && number <= max) return number;
        } catch (NumberFormatException ignored) {
            // Missing and non-numeric fields share the range message.
        }
        throw new IllegalArgumentException(label + "须为 " + min + " 至 " + max + " 之间的整数。");
    }

    private static double interpolatedRank(int score) {
        for (int i = 1; i < SCORES.length; i++) {
            if (score <= SCORES[i]) {
                double fraction = (score - SCORES[i - 1]) / (double) (SCORES[i] - SCORES[i - 1]);
                return RANKS[i - 1] + fraction * (RANKS[i] - RANKS[i - 1]);
            }
        }
        return 1;
    }

    private static final class School {
        final String name, city, type, majors;
        final int rank;

        School(String name, String city, String type, int rank, String majors) {
            this.name = name;
            this.city = city;
            this.type = type;
            this.rank = rank;
            this.majors = majors;
        }
    }
}
