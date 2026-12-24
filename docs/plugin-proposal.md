# Plugin cho markdown-explorer: interface và mô hình bảo mật

Tài liệu thiết kế cơ chế plugin của mdv. Plugin đầu tiên là plugin của tab MDV trong mod dock: thêm nút "Gửi comment" lên trang web để gửi comment về đúng phiên Claude Code, thay cho nút trong CLI.

## 1. Plugin là gì và chạy ở đâu

Plugin là một ES module JavaScript do người chạy mdv chỉ định qua dòng lệnh:

```
mdv <thư mục> --plugin /đường/dẫn/plugin/index.js [--plugin ...]
```

Plugin có hai nửa:

1. Nửa server: module được mdv import lúc khởi động, chạy trong chính process mdv.
2. Nửa trang web (không bắt buộc): một ES module mdv phục vụ cho trang, trang import sau khi tải xong.

Mức tin cậy của plugin bằng mức tin cậy của chính lệnh mdv. Nửa server chạy với toàn quyền của process (đọc ghi mọi file user được phép, mở mạng, chạy lệnh). Nửa trang web chạy cùng origin với app.js nên làm được mọi việc app.js làm. mdv không cố cô lập plugin: node:vm không phải ranh giới bảo mật, và một sandbox thật (worker không quyền, iframe khác origin) đổi lấy độ phức tạp không cân với việc plugin do chính user chọn chạy.

Vì vậy ranh giới bảo mật không nằm giữa mdv và plugin. Nó nằm ở ba chỗ, mỗi chỗ một mục bên dưới:

1. Ai được quyết định nạp plugin nào (mục 4).
2. Ai được gọi route của plugin (mục 5).
3. Nội dung markdown có chạy được script trong trang hay không (mục 6). Đây là chỗ hở lớn nhất hiện nay.

## 2. Interface phía server

### Module xuất gì

```js
export default {
  name: 'dock',          // ^[a-z0-9-]{1,32}$, duy nhất trong một lần chạy
  apiVersion: 1,         // phiên bản interface plugin mà module viết theo
  client: './client.js', // tuỳ chọn, tương đối với file plugin
  localOnly: true,       // mặc định true, xem mục 4
  async setup(api) { ... },
};
```

mdv kiểm tra lần lượt và từ chối khởi động (exit code 2, in lý do) khi một điều sau sai:

1. name khớp regex và không trùng plugin khác.
2. apiVersion nằm trong tập mdv hỗ trợ. Bản đầu chỉ hỗ trợ 1.
3. setup là hàm.
4. Các điều kiện nạp ở mục 4.
5. setup chạy xong không ném lỗi.

Plugin lỗi thì mdv không chạy tiếp mà thiếu plugin. Bên gọi mdv (dock) dựa vào plugin để có nút gửi, nên một mdv chạy thiếu plugin trông như chạy bình thường nhưng mất chức năng mà không ai biết.

### mdv đưa cho plugin những gì

Đối tượng api truyền vào setup, phiên bản 1:

| Thành phần | Việc làm |
|---|---|
| api.root | Đường dẫn tuyệt đối của thư mục gốc mdv đang phục vụ, chỉ đọc |
| api.readOnly, api.mount, api.version | Giá trị của --read-only, --prefix và phiên bản mdv |
| api.route({ method, path, handler }) | Đăng ký route dưới /api/plugin/\<name\>/\<path\>. method là 'GET' hoặc 'POST'. Khoá áp lên route ở mục 5 |
| api.resolve(rel) | Trả Promise của đường dẫn tuyệt đối (realpath) của rel sau safeResolve. Reject PathError khi rel thoát khỏi root |
| api.emit(type, data) | Đẩy một sự kiện xuống mọi trang đang mở, qua luồng sự kiện chung ở mục 3. mdv nhớ sự kiện cuối của mỗi type và phát lại cho trang vừa kết nối hoặc kết nối lại. type 'dirty' và 'path' dành cho trang, api.emit ném lỗi với hai tên này |
| api.notify(type, data) | In cho process cha một dòng trên stdout: tiền tố "mdv-plugin: " rồi JSON.stringify({ plugin, type, data }). mdv tự điền plugin từ name, nên plugin không mạo danh được plugin khác. JSON.stringify thoát ký tự xuống dòng nên mỗi sự kiện nằm trên đúng một dòng. data không serialize được thì notify ném lỗi. stdout đã đóng (EPIPE) thì mdv bỏ qua im lặng |
| api.onClose(fn) | Đăng ký hàm dọn dẹp, chạy khi server đóng |

handler nhận { body, query }. body luôn là object: POST không có body thì mdv coi là {}, body là JSON hợp lệ nhưng không phải object thì mdv trả 400 trước khi gọi handler. query là object chuỗi, khoá lặp lấy giá trị cuối. handler trả về một giá trị JSON hoặc undefined. mdv gửi kết quả với status 200 (204 khi undefined). handler ném lỗi thì mdv trả 500 với nội dung cố định "Plugin error" và in lỗi ra stderr, không đưa stack trace xuống trang.

Plugin không nhận req và res thô. mdv giữ phần đọc body, giới hạn kích thước, parse JSON và ghi response, để mọi route plugin đi qua cùng một chỗ kiểm tra mà plugin không bỏ qua được. path của route khớp regex ^[a-z0-9-]{1,32}$, không có tham số động: tham số đi trong query hoặc body.

### Plugin không được làm gì

Đây là quy ước cho người viết plugin, mdv không ép được vì plugin chạy toàn quyền:

1. Không tự tạo server hay mở cổng khác. Mọi thứ đi qua api.route để có đủ khoá.
2. Không đọc file theo đường dẫn lấy từ request mà không qua api.resolve.
3. Route gây hành động ra ngoài mdv (gửi prompt, chạy lệnh) nhận ý định, không nhận nội dung. Ví dụ route "send" của dock không có body: nó chỉ nói "gửi ngay", còn gửi gì thì dock tự đọc từ file. Kẻ gọi được route khi đó chỉ kích hoạt được đúng việc user đã chuẩn bị, không chèn được nội dung của mình.

## 3. Interface phía trang web

### Nạp script của plugin

1. Lúc khởi động, mdv đọc file client của từng plugin vào bộ nhớ, một lần. Sửa file client sau đó không có tác dụng tới khi mdv chạy lại.
2. mdv phục vụ nội dung đó tại /plugin/\<name\>/client.js, Content-Type text/javascript. Ngoài đúng các URL này, mdv không phục vụ file nào khác từ thư mục plugin.
3. /api/config thêm trường plugins: [{ name, client }], client là URL tương đối hoặc null.
4. app.js đọc config xong thì import() từng client, gọi hàm export default của module với một đối tượng ctx riêng cho plugin đó. Một client ném lỗi thì trang ghi lỗi vào console, hiện ở vùng nút plugin dòng "plugin \<name\>: client lỗi" và chạy tiếp, plugin khác không bị ảnh hưởng. Dòng báo lỗi cần thiết vì nút của plugin biến mất mà không có dấu hiệu nào khác.

### Đối tượng ctx, phiên bản 1

| Thành phần | Việc làm |
|---|---|
| ctx.addButton({ id, label, onClick }) | Thêm nút vào vùng nút plugin ở thanh đầu khung tài liệu |
| ctx.setButton(id, { label, disabled, title }) | Đổi nhãn, khoá hoặc mở nút |
| ctx.call(path, body) | POST tới /api/plugin/\<name\>/\<path\> với Content-Type application/json, gửi "{}" khi body là undefined. Resolve JSON của response, resolve undefined khi 204, reject Error có trường status khi response không phải 2xx. Plugin không cần tự dựng header |
| ctx.get(path, query) | GET tương ứng |
| ctx.on(type, fn) | Nghe sự kiện plugin này emit, và sự kiện của trang: 'dirty' (buffer có thay đổi chưa lưu hay không), 'path' (đổi file đang xem) |
| ctx.isDirty(), ctx.currentPath() | Trạng thái hiện tại của trang |
| ctx.toast(text) | Hiện thông báo ngắn theo kiểu sẵn có của trang |

Nhãn nút và nội dung toast đặt bằng textContent, không bao giờ bằng innerHTML, theo đúng quy ước app.js đang dùng cho tên file.

### Luồng sự kiện chung

Luồng sự kiện hiện có (/api/events) gắn với một file. Plugin cần một luồng không gắn file, nên thêm /api/plugin-events: một kết nối SSE mỗi trang, mỗi sự kiện mang { plugin, type, data }. Trang chỉ chuyển một sự kiện tới ctx của đúng plugin có tên trong trường plugin. Luồng này là GET, đi qua khoá Host và khoá mật khẩu như các GET khác.

## 4. Ai được quyết định nạp plugin

### Các bên có thể tấn công

| Bên tấn công | Với tới mdv bằng cách nào |
|---|---|
| Trang web lạ mở cùng trình duyệt | Gửi request tới http://127.0.0.1:\<cổng\>, hoặc trỏ tên miền của nó về 127.0.0.1 (DNS rebinding) |
| Nội dung markdown độc hại | File nằm trong thư mục mdv phục vụ: tài liệu đối tác, file Claude tải về, câu trả lời của Claude có trích nội dung lạ |
| Người cùng mạng | Khi mdv bind địa chỉ khác 127.0.0.1, hoặc đứng sau tunnel với --allow-host |
| Process khác của cùng user | Không phòng được: process đó đã đọc ghi được mọi thứ mdv đọc ghi |

### Tài sản cần giữ

1. Quyền gửi prompt vào Claude Code dưới danh nghĩa user. Dock gửi với asUser, Claude coi đó là lời user và làm theo, kể cả sửa code, chạy lệnh. Đây là tài sản giá trị nhất mà plugin dock thêm vào mdv.
2. File trên đĩa, như hiện nay.

### Điều kiện nạp

1. Plugin chỉ đến từ cờ --plugin. Không có file cấu hình trong thư mục gốc, không có biến môi trường, không có route nạp plugin. Thư mục gốc là dữ liệu, có thể đến từ bên ngoài, nên không được quyết định mã nào chạy.
2. File plugin và file client phải nằm ngoài thư mục gốc, so bằng phép so phân đoạn sau path.relative như safeResolve, trên đường dẫn thật (realpath). File nằm trong gốc thì có thể bị đổi qua các lệnh ghi của chính mdv hoặc bởi tài liệu được chép vào.
3. Trên Linux và macOS, file plugin, file client và mọi thư mục từ thư mục chứa chúng lên tới / phải thuộc về user đang chạy mdv hoặc root (uid bằng process.getuid() hoặc 0), và không ghi được bởi group hoặc others (mode & 0o022 bằng 0). Phải kiểm tra cả thư mục cha vì ai ghi được một thư mục cha thì đổi tên được thư mục plugin rồi đặt thư mục khác vào chỗ đó. Windows bỏ qua kiểm tra này.
4. localOnly (mặc định true): mdv từ chối nạp plugin khi --host khác 127.0.0.1 và localhost, hoặc khi có --allow-host. Plugin dock giữ mặc định. Plugin nào muốn chạy khi mdv mở ra mạng phải tự khai localOnly: false, và khi đó mdv đòi thêm --password.

## 5. Ai được gọi route của plugin

### Khoá theo method

Route POST của plugin mang đủ khoá của một lệnh ghi, cùng thứ tự với handleWrite:

1. Host (hostAllowed), chặn DNS rebinding.
2. Phiên đăng nhập khi có --password.
3. --read-only: từ chối, giống /api/shutdown. Chế độ chỉ đọc nghĩa là trang không gây được thay đổi nào.
4. Origin (originAllowed), từ chối khi thiếu Origin. Chặn CSRF: trang lạ POST tới localhost được, đọc response thì không, nhưng hành động vẫn xảy ra nếu không có khoá này.
5. Content-Type application/json. Một form HTML không gửi được kiểu này, còn fetch khác origin phải qua preflight mà mdv không trả lời.
6. Body tối đa 64 KiB, parse JSON lỗi thì 400.

Route GET chỉ mang khoá Host và khoá mật khẩu, như mọi GET của mdv. CORS chặn trang lạ đọc response. Vì vậy route GET không được gây tác dụng phụ: mdv không ép được điều này, plugin phải tự giữ.

### Vì sao không dùng token

Một token bí mật mà trang nhận qua /api/config rồi gửi kèm request không thêm được gì. Trang lạ khác origin đã bị khoá Origin chặn. Script chạy trong chính trang thì đọc được token như app.js đọc. Token chỉ tạo cảm giác an toàn. Chỗ phải đóng là chặn script lạ chạy trong trang, ở mục 6.

## 6. Chỗ hở phải đóng trước khi có plugin

Trạng thái: đã đóng trong mã, chưa commit. Phần CSP trên trang, nosniff và header cho /files ở dưới mô tả đúng hành vi hiện tại của server.js (pageCsp, assetHeaders). Test ở test/headers.test.js và e2e/csp.spec.js. Mermaid vẫn render dưới CSP mà không cần 'unsafe-eval'. Lớp chống phủ nút (contain: paint) chưa làm vì chưa có nút plugin nào.

### Hiện trạng trước khi sửa

1. render.js tạo markdown-it với html: true. HTML thô trong file markdown đi nguyên vào kết quả render.
2. app.js gán kết quả vào docEl.innerHTML.
3. Mọi response không có header Content-Security-Policy.

Một file markdown chứa \<img src=x onerror="..."\> chạy được script trong trang, cùng origin với mdv. Hôm nay script đó đã gọi được các lệnh ghi file, vì nó gửi đúng Origin của trang. Khi có plugin dock, nó gọi được route gửi prompt. Kẻ viết một tài liệu mà user mở trong mdv khi đó gửi được lệnh vào Claude dưới danh nghĩa user.

Đường thứ hai đi qua /files. handleAsset phục vụ ảnh trong root, gồm cả SVG với Content-Type image/svg+xml, không có CSP và không có X-Content-Type-Options. Script inline trong SVG chạy cùng origin khi user mở thẳng /files/x.svg hoặc khi markdown nhúng SVG đó bằng iframe. Với --serve-all còn thêm: file .html được phục vụ như text/html, và file bất kỳ nạp được bằng thẻ script vì không có nosniff.

### Cách đóng: Content-Security-Policy trên trang

mdv gửi header sau trên index.html và login.html:

```
default-src 'self';
script-src 'self';
style-src 'self' 'unsafe-inline';
img-src 'self' data: http: https:;
connect-src 'self';
frame-src 'none';
object-src 'none';
base-uri 'none';
form-action 'self';
frame-ancestors 'none'
```

1. script-src 'self' chặn mọi script inline: thẻ script trong markdown, thuộc tính onerror, onclick, liên kết javascript:. HTML thô vẫn hiển thị như cũ, chỉ không chạy được.
2. connect-src 'self' chặn script lọt qua (nếu có) gửi dữ liệu ra ngoài bằng fetch.
3. frame-src 'none' và object-src 'none' chặn markdown nhúng trang hay file khác (kể cả SVG trong /files) vào iframe, object, embed.
4. frame-ancestors 'none' chặn trang lạ nhúng mdv vào iframe rồi lừa user bấm nút gửi (clickjacking).
5. form-action 'self' cộng khoá Content-Type ở mục 5: một form trong markdown gửi về mdv được nhưng bị từ chối vì không phải application/json.
6. img-src cho phép ảnh từ xa để không làm hỏng tài liệu đang có ảnh ngoài. Ảnh từ xa vẫn lộ việc user đang mở tài liệu, như hiện nay.

Việc phải làm kèm theo:

1. Script inline dùng hash sha256 trong script-src, mỗi trang một danh sách hash. index.html có một script inline (đọc theme và trạng thái pane trước lần vẽ đầu). login.html có hai (theme và logic form). login.html không tách được script ra file tĩnh: nó được trả thay cho mọi URL khi chưa đăng nhập, còn /static nằm sau cổng đăng nhập. mdv tính hash lúc khởi động từ byte thật của file, nên sửa file không làm lệch hash.
2. public/vendor/mermaid.min.js có chỗ gọi Function(). Phải chạy e2e có sơ đồ mermaid dưới CSP. Nếu mermaid cần 'unsafe-eval' thì thêm, vì 'unsafe-eval' không mở lại script inline hay thuộc tính sự kiện, script lạ vẫn cần một chỗ đứng để gọi eval.
3. Mermaid chèn thẻ style vào SVG, cần 'unsafe-inline' ở style-src. CSS chèn vào không chạy được script.
4. Cập nhật đoạn mô hình đe dọa trong README (hiện ghi HTML render ra không được sanitize, đừng trỏ mdv vào markdown không do mình viết) và dòng tương ứng trong CLAUDE.md của repo, cho khớp với CSP mới và với plugin.

### Cách đóng: header trên mọi response khác

1. X-Content-Type-Options: nosniff trên mọi response.
2. Mọi response từ /files mang Content-Security-Policy: sandbox. File mở trực tiếp khi đó chạy trong origin rỗng, script trong SVG hay HTML không gọi được route nào của mdv.
3. Với --serve-all, chỉ ảnh, pdf và txt được phục vụ inline. Kiểu khác trả kèm Content-Disposition: attachment.

### Rủi ro còn lại sau CSP

HTML thô vẫn hiển thị và style-src giữ 'unsafe-inline'. Markdown độc hại vẫn đặt được một phần tử position: fixed, pointer-events: none phủ lên nút của plugin: user thấy nhãn giả, click đi xuyên xuống nút thật. Tác hại giới hạn ở việc kích hoạt hành động user đã chuẩn bị (route nhận ý định, không nhận nội dung). Giảm bằng contain: paint trên khung tài liệu, để phần tử fixed bên trong không thoát ra ngoài khung và không phủ được vùng nút plugin.

Phương án sanitize HTML (lọc thẻ và thuộc tính) bị loại vì cần thêm dependency và làm hỏng HTML hợp lệ trong tài liệu. Phương án render tài liệu trong iframe sandbox bị loại vì phá scrollspy, outline và comment đang bám vào DOM của khung giữa.

## 7. Plugin dock

### Đặt ở đâu và ai nạp

Plugin nằm trong mod dock (ví dụ ~/.claude/mods/dock/mdv-plugin/, gồm index.js và client.js). Dock dò mdv --help có --plugin hay không, cùng cách đang dò --title. Có thì truyền --plugin khi spawn mdv, không có thì chạy như hiện nay và chỉ có nút gửi trong CLI.

### Luồng gửi comment

1. Trang: user bấm nút "Gửi N comment" do client.js thêm. Nút bị khoá khi ctx.isDirty() là true, nhãn đổi thành "Lưu trước khi gửi", vì dock đọc comment từ file trên đĩa và sẽ gửi thiếu phần chưa lưu.
2. Trang gọi ctx.call('send'), không có body.
3. Server plugin nhận POST /api/plugin/dock/send sau đủ khoá ở mục 5, gọi api.notify('send', {}).
4. mdv in ra stdout một dòng: mdv-plugin: {"plugin":"dock","type":"send","data":{}}.
5. Dock: vòng lặp đọc stdout trong startServer chạy suốt đời process, nhưng hiện nhận từng chunk và bỏ qua mọi output sau khi tìm được URL. Sửa vòng lặp: giữ một bộ đệm dòng qua các chunk (một dòng có thể bị cắt giữa hai chunk, một chunk có thể chứa nhiều dòng), bỏ dòng dài quá 4 KiB, và đọc tiếp sau khi có URL. Dòng bắt đầu đúng bằng "mdv-plugin: ", parse JSON được, plugin là "dock", type là "send" thì xử lý ở bước 6. Dòng không khớp thì bỏ qua.
6. Dock đang busy thì không gửi, ghi lý do vào last.text. Không busy thì gọi sendFeedback như nút trong CLI. Khoá busy phải nằm ở dock, vì ai gọi được route send thì gọi được cả lúc nút trên trang đang khoá. Khoá dirty ở bước 1 chỉ là tiện ích giao diện, không phải khoá an toàn.
7. Dock ghi kết quả vào \<thư mục phiên\>/.orig/dock-status.json (mục kế tiếp).

### Kênh trả kết quả về trang

Dock ghi .orig/dock-status.json mỗi khi một trong các giá trị sau đổi:

```json
{ "pending": 3, "busy": false, "last": { "at": 1766563200000, "text": "Sent 3 comment(s) from 2 file(s)." } }
```

1. pending: số comment chưa gửi, dock đang đếm mỗi 2 giây.
2. busy: Claude đang chạy một lượt.
3. last: kết quả lần gửi gần nhất, trang hiện bằng ctx.toast.

Dock ghi file tạm rồi rename, để plugin không đọc phải JSON ghi dở. Server plugin đọc lại file mỗi giây bằng setInterval, so nội dung với lần trước, khác thì api.emit('status', nội dung). Parse lỗi thì bỏ qua và đọc lại ở nhịp sau. Nhờ mdv phát lại sự kiện cuối (mục 2), trang mở sau hoặc vừa kết nối lại nhận ngay trạng thái hiện tại. Thư mục .orig bắt đầu bằng dấu chấm nên không hiện trong cây file.

Nhãn và trạng thái nút, xét từ trên xuống, dòng đầu tiên khớp thắng:

| Điều kiện | Nhãn | Nút |
|---|---|---|
| Chưa nhận sự kiện status nào | Đang kết nối | Khoá |
| busy là true | Claude đang chạy | Khoá |
| ctx.isDirty() là true | Lưu trước khi gửi | Khoá |
| pending bằng 0 | Không có comment | Khoá |
| Còn lại | Gửi \<pending\> comment | Mở |

### Điều kiện phía dock phải sửa trước

Trạng thái: quy tắc 1 và 2 dưới đây đã có trong feedbackOf, kèm test trong tests/dock.test.tsx của mod. Riêng phần báo "file thiếu bản gốc" vào last.text chờ tới khi có dock-status.json.

Trước khi sửa, feedbackOf coi mọi dòng bắt đầu bằng [markdown-explorer-comment] là comment của user, không so với bản gốc. Một file theo dõi, hoặc một câu trả lời của Claude có trích nội dung lạ, chứa sẵn dòng như vậy sẽ được gửi đi như lời user. Có nút một chạm trên web thì đường này dễ bị kích hoạt hơn. Quy tắc mới:

1. Chỉ gửi những dòng comment không có trong bản gốc ở .orig, so theo đa tập: một dòng xuất hiện hai lần trong file hiện tại và một lần trong bản gốc thì gửi một lần.
2. Không có bản gốc (orig là null) thì không gửi comment nào của file đó, và báo trong last.text rằng file thiếu bản gốc. Bản gốc phải có từ lúc dock ghi file câu trả lời hoặc chép file theo dõi, nên thiếu bản gốc là trạng thái lỗi.
3. Nhánh sửa thẳng (edits, tính bằng lineDiff) đã so với bản gốc, nên dòng có sẵn trong file không lọt qua. Dòng comment bị loại khỏi lineDiff như hiện nay.

## 8. Tương thích và phiên bản

1. mdv cũ không có --plugin: dock dò qua --help, không truyền cờ, giữ nút trong CLI.
2. Plugin viết theo apiVersion mdv không hỗ trợ: mdv từ chối khởi động và in "plugin \<name\> needs plugin API \<n\>, this mdv supports \<danh sách\>". Dock hiện lỗi đó trên tab như lỗi mdv dừng hiện nay.
3. Thêm thành phần mới vào api hoặc ctx mà không đổi ý nghĩa thành phần cũ: giữ apiVersion. Đổi hoặc bỏ một thành phần: tăng apiVersion, mdv hỗ trợ song song phiên bản cũ ít nhất một bản minor.
4. --help của mdv liệt kê --plugin kèm một dòng cảnh báo: plugin chạy với toàn quyền của mdv.

## 9. Kiểm thử

Test khoá phải dùng http.request, không dùng fetch: fetch bỏ header Origin và Host một cách im lặng, test luôn xanh mà khoá không chạy (quy ước có sẵn trong test/write.test.js).

Server, node:test:

1. Route POST của plugin từ chối khi Host lạ, thiếu Origin, Origin sai, Content-Type khác JSON, body quá 64 KiB, --read-only, chưa đăng nhập khi có --password. Mỗi trường hợp một test, handler của plugin không được gọi.
2. Route GET của plugin từ chối Host lạ và khi chưa đăng nhập.
3. mdv từ chối khởi động khi: name sai regex, trùng name, apiVersion lạ, setup ném lỗi, file plugin nằm trong root (cả qua symlink), file ghi được bởi others, localOnly với --host 0.0.0.0, localOnly với --allow-host.
4. /plugin/\<name\>/client.js chỉ phục vụ đúng file đã khai, không đi được sang file khác bằng ../ hay mã hoá phần trăm.
5. api.resolve ném PathError với đường dẫn thoát root.
6. handler ném lỗi thì response là 500 "Plugin error", không lộ stack.
7. api.notify in đúng một dòng khi data chứa ký tự xuống dòng.
8. Header Content-Security-Policy có mặt trên index.html và login.html, hash khớp với script inline thật. nosniff có mặt trên mọi response. Response từ /files mang CSP sandbox.
9. Body rỗng của POST plugin thành {}, body là mảng hoặc số thì 400.
10. api.emit với type 'dirty' hoặc 'path' ném lỗi. Trang kết nối sau nhận được sự kiện cuối của mỗi type.
11. Quyền file plugin: file của user khác, thư mục cha ghi được bởi others, đều làm mdv từ chối khởi động.

Trình duyệt, Playwright:

1. Tài liệu chứa \<img onerror\>, \<script\>, liên kết javascript:, iframe trỏ tới một SVG có script trong root, không chạy được script: đặt một biến toàn cục trong payload và khẳng định nó không tồn tại. Mở thẳng /files/x.svg có script cũng không gọi được route nào của mdv.
2. Sơ đồ mermaid vẫn render dưới CSP.
3. Theme tối không nháy khi tải trang dưới CSP.
4. Nút của plugin mẫu hiện, bấm gọi đúng route, nhận sự kiện emit và cập nhật nhãn; nút khoá khi buffer chưa lưu.
5. Client của một plugin ném lỗi thì trang và plugin khác vẫn chạy.
