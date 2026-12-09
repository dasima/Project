import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.stream.Collectors;

public final class Main {
    private static final int MAX_BODY = 2_000_000;
    private static final Path SITE = Path.of("dist").toAbsolutePath().normalize();

    public static void main(String[] args) throws IOException {
        int port = args.length == 0 ? 8896 : Integer.parseInt(args[0]);
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        server.setExecutor(Executors.newFixedThreadPool(8));
        server.createContext("/api/", Main::api);
        server.createContext("/", Main::staticFile);
        server.start();
        System.out.printf("择途志愿  http://127.0.0.1:%d/%n", port);
    }

    private static void api(HttpExchange exchange) throws IOException {
        try {
            if (!"POST".equals(exchange.getRequestMethod())) {
                exchange.getResponseHeaders().set("Allow", "POST");
                respond(exchange, 405, Map.of("error", "此接口需要 POST 请求。"));
                return;
            }
            byte[] body = exchange.getRequestBody().readNBytes(MAX_BODY + 1);
            if (body.length > MAX_BODY) {
                respond(exchange, 413, Map.of("error", "请求过大，请减少本次导入的数据。"));
                return;
            }
            Map<String, String> input = new LinkedHashMap<>();
            for (String field : new String(body, StandardCharsets.UTF_8).split("&")) {
                String[] pair = field.split("=", 2);
                if (pair.length == 2) {
                    input.put(URLDecoder.decode(pair[0], StandardCharsets.UTF_8),
                              URLDecoder.decode(pair[1], StandardCharsets.UTF_8));
                }
            }
            Map<String, ?> result;
            switch (exchange.getRequestURI().getPath()) {
                case "/api/predict": result = Guidance.predict(input); break;
                case "/api/assess": result = Guidance.assess(input); break;
                case "/api/clean": result = AdmissionsCsv.clean(input.getOrDefault("csv", "")); break;
                default:
                    respond(exchange, 404, Map.of("error", "接口不存在。"));
                    return;
            }
            respond(exchange, 200, result);
        } catch (IllegalArgumentException invalid) {
            respond(exchange, 400, Map.of("error", invalid.getMessage()));
        } finally {
            exchange.close();
        }
    }

    private static void staticFile(HttpExchange exchange) throws IOException {
        try {
            if (!"GET".equals(exchange.getRequestMethod())) {
                exchange.getResponseHeaders().set("Allow", "GET");
                exchange.sendResponseHeaders(405, -1);
                return;
            }
            String url = exchange.getRequestURI().getPath();
            Path file = SITE.resolve("/".equals(url) ? "index.html" : url.substring(1)).normalize();
            if (!file.startsWith(SITE) || !Files.isRegularFile(file)) {
                exchange.sendResponseHeaders(404, -1);
                return;
            }
            String name = file.getFileName().toString();
            String type = name.endsWith(".js") ? "text/javascript; charset=utf-8"
                        : name.endsWith(".css") ? "text/css; charset=utf-8"
                        : name.endsWith(".jpg") ? "image/jpeg"
                        : "text/html; charset=utf-8";
            exchange.getResponseHeaders().set("Content-Type", type);
            exchange.getResponseHeaders().set("X-Content-Type-Options", "nosniff");
            exchange.sendResponseHeaders(200, Files.size(file));
            Files.copy(file, exchange.getResponseBody());
        } finally {
            exchange.close();
        }
    }

    private static void respond(HttpExchange exchange, int status, Map<String, ?> payload) throws IOException {
        byte[] data = json(payload).getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        exchange.getResponseHeaders().set("Cache-Control", "no-store");
        exchange.sendResponseHeaders(status, data.length);
        exchange.getResponseBody().write(data);
    }

    private static String json(Object value) {
        if (value instanceof Map<?, ?>) {
            return ((Map<?, ?>) value).entrySet().stream()
                    .map(entry -> json(entry.getKey()) + ":" + json(entry.getValue()))
                    .collect(Collectors.joining(",", "{", "}"));
        }
        if (value instanceof Collection<?>) {
            return ((Collection<?>) value).stream().map(Main::json).collect(Collectors.joining(",", "[", "]"));
        }
        if (value instanceof Number || value instanceof Boolean) return value.toString();
        StringBuilder result = new StringBuilder("\"");
        for (char character : value.toString().toCharArray()) {
            if (character == '"' || character == '\\') result.append('\\').append(character);
            else if (character < 32) result.append(String.format("\\u%04x", (int) character));
            else result.append(character);
        }
        return result.append('"').toString();
    }
}
