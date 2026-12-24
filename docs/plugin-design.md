# Plugin cho markdown-explorer: thiết kế

Tài liệu thiết kế cơ chế plugin của mdv, bản 1. Khi tài liệu này được chốt, plugin-proposal.md bị xoá khỏi docs/: phần mô hình đe dọa và các khoá của bản đó đã chuyển sang mục 13, phần interface được thiết kế lại từ người dùng và ca sử dụng.

Quy ước trong tài liệu: "bản 1" là phạm vi làm ngay. "Đặt chỗ" là phần đã có tên và hình dạng trong interface nhưng chưa làm; plugin dò được nó có hay chưa (mục 12). "Vòng lặp chính" của Claude Code là lượt trả lời user, phân biệt với lượt của subagent và agent nền.

## 1. Plugin giải quyết việc gì, và không giải quyết việc gì

mdv là công cụ đọc và comment markdown. Có những việc gắn chặt với một quy trình riêng, không thuộc về mdv, nhưng người dùng muốn làm ngay trên trang mdv: điều khiển một phiên Claude Code đang chạy, xem file nào có comment chưa gửi, gửi đoạn đang đọc cho một công cụ khác. Plugin cho phép người chạy mdv gắn thêm những việc đó mà không sửa mã mdv.

Mục tiêu:

1. Plugin dựng được giao diện tùy ý trong vùng được cấp, và có nửa chạy trên server để làm việc mà trang không làm được.
2. Interface đủ ổn định để plugin viết hôm nay còn chạy khi mdv thêm vùng mới.
3. Lỗi của một plugin không làm hỏng trang hay plugin khác.

Không phải mục tiêu:

1. Cô lập plugin khỏi mdv. Plugin được tin như chính lệnh mdv (mục 13 giải thích vì sao).
2. Cài plugin từ trình duyệt, kho plugin, cập nhật tự động. Plugin chỉ đến từ dòng lệnh.
3. Cho plugin thay giao diện có sẵn của mdv tùy ý. Plugin thêm vào vùng được cấp và trang trí qua hook có tên; sửa DOM của mdv nằm ngoài cam kết.

## 2. Ai dùng và dùng để làm gì

### Các vai

1. Người đọc: người mở trang mdv. Họ thấy plugin qua các tab và nhãn, không cần biết plugin là gì.
2. Người viết plugin: viết một thư mục gồm manifest, nửa server, nửa trang. Plugin đầu tiên là plugin Claude của mod dock; về sau có thể là người khác.
3. Chương trình chạy mdv (host): thứ truyền cờ --plugin khi khởi động mdv và đọc stdout của nó. Với plugin Claude, host là mod dock của Claude Code.

### Ca sử dụng bản 1 phải phục vụ

| Mã | Ca sử dụng | Cần gì từ interface |
|---|---|---|
| U1 | Xem trạng thái phiên Claude (đang chạy, chờ duyệt trong CLI, xong và chờ mình) ngay trên trang, kể cả khi dock đang thu gọn | View trong container dock, nhãn tab có tóm tắt và mức trạng thái, sự kiện server đẩy xuống trang và còn đúng khi trang mở sau |
| U2 | Gõ prompt trên trang và gửi vào phiên Claude, biết chắc prompt đã vào hay bị từ chối | View có ô nhập, route nhận nội dung, kênh từ plugin sang host, kết quả trả ngược gắn với từng lần gửi |
| U3 | Dừng lượt Claude đang chạy | Route nhận ý định, kênh như U2 |
| U4 | Gửi các comment đã viết trong mdv về Claude, kể cả khi buffer đang mở chưa lưu | Trạng thái dirty và đang soạn comment của tài liệu, thao tác lưu, route nhận ý định |
| U5 | Mở câu trả lời mới của Claude khi lượt xong | Mở một file trong trang |

### Ca sử dụng bản 1 chỉ cần không chặn đường

| Mã | Ca sử dụng | Phần đặt chỗ |
|---|---|---|
| F1 | Gắn nhãn từng file trong cây: có comment chưa gửi, trạng thái git | Decorator cho cây file |
| F2 | Panel bên phải cạnh Outline và Comments, ví dụ liên kết ngược tới tài liệu đang đọc | Container right-pane |
| F3 | Khối trong explorer, ví dụ danh sách task | Container left-pane |
| F4 | Bôi một đoạn rồi chọn "Hỏi Claude về đoạn này" | Menu trên vùng chọn, tham chiếu tới command |
| F5 | Gọi hành động của plugin bằng phím tắt hoặc bảng lệnh | Command, keybinding, bảng lệnh |

Một interface phục vụ được U1 đến U5 mà không có chỗ cho F1 đến F5 sẽ phải phá khi làm F1. Vì vậy mục 5 dựng mô hình khái niệm đủ cho cả hai nhóm, rồi mục 15 mới cắt phạm vi bản 1.

## 3. Các hệ plugin đi trước làm thế nào

| Hệ | Cách làm | Bài học cho mdv |
|---|---|---|
| VS Code | package.json khai tĩnh trong contributes: views, viewsContainers, commands, menus, keybindings. Extension chỉ chạy khi có activationEvents. activate(context) nhận context.subscriptions để đẩy các Disposable vào, extension tắt thì mọi thứ tự gỡ. View dạng webview được dựng lười qua resolveWebviewView khi lần đầu hiện. engines.vscode khai khoảng phiên bản. API chưa ổn định nằm sau enabledApiProposals | Khai tĩnh cho phép app dựng khung (tab, menu) trước khi mã plugin chạy. Mọi đăng ký trả về thứ gỡ được. Dựng view lười. API thử nghiệm phải khai mới dùng được |
| Obsidian | Plugin là lớp có onload và onunload, đăng ký qua registerView, addCommand, addRibbonIcon, registerEvent (tự gỡ khi unload). manifest.json có minAppVersion. Nhiều plugin sửa DOM của app trực tiếp | Tự gỡ khi unload là đúng. Plugin sửa DOM thô vỡ mỗi khi app đổi giao diện, và app bị trói vào DOM cũ: cam kết chỉ nên phủ API có tên |
| Mod engine của Claude Code (dock) | Mỗi tab của band có nhãn gồm tên, tóm tắt ngắn và một trong ba mức: ổn, cần chú ý, nguy cấp | Người dùng đọc trạng thái từ nhãn khi chưa mở tab. mdv dùng cùng ba mức để hai dock nói cùng một ngôn ngữ |
| Figma | Mã plugin chạy trong sandbox, giao diện plugin chạy trong iframe, hai bên nói chuyện qua postMessage | Cô lập mạnh nhưng mọi tương tác thành tin nhắn bất đồng bộ, theme phải truyền tay. mdv không cần mức cô lập này (mục 13) |

## 4. Nguyên tắc thiết kế

1. Chỉ cam kết thứ có tên. Mọi thứ plugin dựa vào phải là thành phần của manifest, api hay ctx. DOM của mdv, tên class, biến CSS nội bộ có thể đổi ở bất kỳ bản nào.
2. Khai trước, chạy sau. Plugin khai trong manifest những gì nó đóng góp. mdv dựng khung và kiểm tra điều kiện từ manifest, không cần chạy mã plugin.
3. Mọi đăng ký gỡ được. Mỗi lần đăng ký trả về một Disposable. Khi plugin tắt, mdv gỡ hết theo thứ tự ngược, plugin không để lại listener hay DOM.
4. Dò năng lực, không đoán phiên bản. Plugin hỏi mdv có hỗ trợ một tính năng có tên hay không. Thứ chưa có thì trả null hoặc false, không ném lỗi.
5. Lỗi khoanh vùng. Lỗi của plugin chỉ ảnh hưởng plugin đó, và lỗi của một view chỉ ảnh hưởng view đó.
6. Quyền theo năng lực. Năng lực nguy hiểm (route nhận nội dung đi thẳng vào một agent) có điều kiện riêng mà mdv ép, không phụ thuộc vào việc plugin nhớ.
7. Mọi yêu cầu gây tác dụng có kết quả. Trang biết một lần gửi đã được nhận, bị từ chối hay không tới được ai, không bao giờ coi "request trả 2xx" là "việc đã xảy ra".
8. Giao diện nhất quán qua token. Plugin lấy màu, font, khoảng cách từ bộ token ổn định của mdv, nên theo theme sáng tối mà không cần biết theme.
9. Thêm vùng mới không phá plugin cũ. Thêm container, decorator hay thành phần ctx là thay đổi cộng thêm, không đổi apiVersion.

## 5. Mô hình khái niệm

```mermaid
flowchart LR
  M[Manifest của plugin<br/>khai contribution] --> C1[View<br/>một tab trong container]
  M --> C2[Command<br/>hành động có id]
  M --> C3[Decorator - đặt chỗ<br/>nhãn trên dòng của cây file]
  C1 --> K1[Container dock - bản 1]
  C1 --> K2[Container right-pane - đặt chỗ]
  C1 --> K3[Container left-pane - đặt chỗ]
  C2 --> S1[Menu, phím tắt, bảng lệnh - đặt chỗ<br/>tham chiếu command theo id]
  P[Nửa trang của plugin] -->|đăng ký provider dựng view| C1
  P -->|đăng ký handler| C2
  P -->|gọi route, nghe sự kiện| SV[Nửa server của plugin]
  SV -->|in dòng mdv-plugin lên stdout| H[Host<br/>ví dụ mod dock]
  H -->|ghi file trạng thái mà plugin đọc| SV
```

| Khái niệm | Định nghĩa |
|---|---|
| Plugin | Một thư mục có manifest, tùy chọn có nửa server và nửa trang. Có name duy nhất |
| Contribution | Một thứ plugin khai trong manifest để mdv dựng khung: view, command, về sau decorator, menu, keybinding |
| Container | Vùng của trang chứa nhiều view dưới dạng tab. Bản 1 có dock. right-pane và left-pane đã đặt tên |
| View | Một tab trong một container. mdv dựng tab từ manifest, plugin dựng nội dung trong một shadow root riêng |
| Command | Một hành động có id dạng \<plugin\>.\<tên\>. Plugin đăng ký handler; menu, phím tắt và bảng lệnh sau này chỉ tham chiếu id |
| Decorator | Đặt chỗ. Provider trả về nhãn cho từng phần tử của một vùng có sẵn (bắt đầu từ dòng cây file) |
| Route payload | Route mà nội dung của request đi thẳng tới một agent hay một lệnh, ví dụ prompt. mdv ép điều kiện riêng cho loại route này (mục 13) |
| Sự kiện giữ lại (retain) | Sự kiện server mà mdv giữ bản cuối theo từng type, để trang mở sau hoặc listener đăng ký sau vẫn nhận được trạng thái hiện tại |
| Host | Chương trình chạy mdv và đọc stdout của nó |
| Disposable | Đối tượng có dispose(), trả về từ mọi lần đăng ký |

## 6. Dock và các container nhìn và chạy ra sao

### Dock

1. Vị trí: khối nổi, dính đáy cửa sổ, căn giữa theo cột nội dung của khung giữa (cùng bề rộng tối đa với tài liệu). Có mặt ở cả chế độ View và Edit.
2. Không có view nào được khai thì không có dock. Trang không đổi gì so với mdv không plugin.
3. Hai trạng thái:
   - Thu gọn: chỉ thanh tab. Mỗi tab hiện tiêu đề, tóm tắt và dấu mức trạng thái.
   - Mở: thanh tab cộng panel của tab đang chọn. Chiều cao mặc định 240px, kéo mép trên để đổi, tối thiểu 120px, tối đa 60% chiều cao cửa sổ.
4. Trạng thái thu gọn, tab đang chọn và chiều cao được nhớ trong localStorage. Mỗi tab trình duyệt đọc lúc mở trang và ghi khi người đọc đổi; các tab đang mở không đồng bộ với nhau.
5. Có một view thì vẫn hiện thanh tab, để nhãn trạng thái luôn có chỗ.
6. Nhiều tab hơn bề ngang: thanh tab cuộn ngang, có mũi tên hai đầu.
7. Thứ tự tab: theo order trong manifest, rồi theo name của plugin, rồi theo id của view.
8. Dấu mức trạng thái giống dock của Claude Code: ổn là dấu tích mờ, cần chú ý là tam giác vàng, nguy cấp là dấu nhân đỏ, không đặt thì không có dấu.
9. Khung tài liệu và khung editor được thêm khoảng đệm đáy bằng chiều cao dock, đo bằng ResizeObserver, để dòng cuối không bị che.
10. Khung tài liệu (#doc) có contain: paint, nên phần tử fixed trong markdown không thoát ra ngoài khung và không phủ được dock. Phần này đã có trong mã (mục 13).

### Thứ tự chồng lớp

Giá trị z-index hiện có trong style.css: thanh đầu pane 1, lớp nền drawer 8, drawer 9, khung soạn comment, nút comment và menu chuột phải 10, lightbox 20, màn hình offline 30. Dock đặt ở 7: dưới lớp nền drawer, nên drawer mobile mở ra nằm trên dock; dưới khung soạn comment, vì khung này gắn với vùng chọn người đọc vừa bôi. Banner nằm trong luồng của khung giữa, không chồng lên dock.

### Bàn phím và trợ năng

1. Phím \` (backtick) khi focus không ở ô nhập: dock thu gọn thì mở và đưa focus vào panel; dock đang mở thì thu gọn. Các phím mdv đang dùng là [, ], /, e, c, Ctrl+K, Ctrl+S, Esc; \` chưa được dùng.
2. Các handler bàn phím của mdv (phím tắt một chữ, Esc thoát chế độ Edit, Ctrl+S) phải bỏ qua mọi sự kiện phát ra từ bên trong một view. Ở mức window, shadow DOM đổi event.target thành phần tử host, nên phép loại ô nhập hiện tại dựa trên event.target không còn đúng: gõ e trong ô prompt sẽ mở editor. mdv dùng event.composedPath() và bỏ qua sự kiện có đường đi qua phần tử chứa view. Đây là thay đổi bắt buộc của bản 1.
3. Esc khi focus ở thanh tab hoặc ở panel mà view không tự xử lý: trả focus về tài liệu.
4. Thanh tab có role tablist, mỗi tab role tab với aria-selected, panel role tabpanel gắn aria-labelledby. Mũi tên trái phải đổi tab khi focus đang ở thanh tab.
5. Phần summary của nhãn nằm trong vùng aria-live polite; phần detail (ví dụ thời gian đã chạy) nằm ngoài vùng đó. Trình đọc màn hình chỉ báo khi trạng thái thật sự đổi, không báo mỗi giây.

### Màn hình nhỏ

1. Từ 760px trở xuống (điểm gãy mobile hiện có của mdv), dock thành tấm đáy rộng hết màn hình. Thanh tab thu gọn cao 40px; mở ra tối đa 70% chiều cao.
2. Drawer trái và phải khi mở nằm trên dock (z-index ở trên).

### Các tình huống khác

1. Màn hình offline (server dừng) phủ cả dock. Nội dung view không bị xoá, để khi server chạy lại không mất chữ đang gõ.
2. Chế độ --read-only: dock vẫn hiện. Route POST của plugin bị từ chối, trừ route khai writes: false (mục 8). Plugin đọc ctx.mdv.readOnly để tự khoá phần tương ứng.
3. In trang: dock ẩn.

### Container right-pane và left-pane (đặt chỗ)

1. right-pane: view thành tab cạnh Outline và Comments. Thanh này hiện là hai nút aria-pressed điều khiển hai khối; khi làm right-pane, mdv chuyển nó sang tablist như dock, giữ số đếm comment, thêm chỗ cho dấu mức. Dưới 1100px pane phải là drawer, view đi theo drawer.
2. left-pane: view thành một khối có tiêu đề gập được trong explorer, đặt dưới cây file.
3. Hai container dùng đúng interface view của dock (mục 9). View khai cho container đặt chỗ thì không hiện, plugin dò được bằng ctx.mdv.supports.

## 7. Manifest

Mỗi plugin là một thư mục có file mdv-plugin.json ở gốc. Cờ dòng lệnh trỏ tới thư mục đó:

```
mdv <thư mục tài liệu> --plugin <thư mục plugin> [--plugin-opt <name>.<khoá>=<giá trị> ...] [--plugin ...]
```

```json
{
  "name": "claude",
  "displayName": "Claude",
  "version": "0.1.0",
  "apiVersion": 1,
  "mdv": ">=0.2.0",
  "server": "./server.js",
  "client": "./client.js",
  "exposure": "local",
  "contributes": {
    "views": [
      { "id": "claude.session", "container": "dock", "title": "Claude", "order": 10 }
    ],
    "commands": [
      { "id": "claude.sendComments", "title": "Gửi comment cho Claude" },
      { "id": "claude.stop", "title": "Dừng lượt Claude đang chạy" }
    ]
  }
}
```

| Trường | Bắt buộc | Ý nghĩa và luật |
|---|---|---|
| name | có | ^[a-z][a-z0-9-]{0,31}$, khác "mdv", duy nhất trong một lần chạy. Là tiền tố của mọi id và đường dẫn của plugin |
| displayName | không | Tên hiện cho người đọc trong thông báo lỗi. Mặc định bằng name |
| version | có | Phiên bản của plugin, dạng X.Y.Z. Chỉ để hiện và ghi log |
| apiVersion | có | Phiên bản interface plugin mà plugin viết theo (mục 12) |
| mdv | không | Điều kiện phiên bản mdv: một hoặc hai vế cách nhau bởi dấu cách, mỗi vế là >=X.Y.Z hoặc <X.Y.Z. mdv tự so, không thêm dependency. Không khớp thì mdv từ chối nạp |
| server | không | Module ES của nửa server, tương đối với thư mục plugin |
| client | không | Module ES của nửa trang, tương đối với thư mục plugin |
| exposure | không | local (mặc định) hoặc network. Xem mục 13 |
| experimental | không | Danh sách tên tính năng thử nghiệm plugin muốn dùng (mục 12) |
| contributes.views | không | Mỗi phần tử: id (\<name\>.\<tên\>), container (dock, right-pane, left-pane), title, order (số, mặc định 100) |
| contributes.commands | không | Mỗi phần tử: id (\<name\>.\<tên\>), title |

--plugin-opt truyền tùy chọn cho một plugin cụ thể, nửa server đọc qua api.options. Giá trị là chuỗi. Plugin Claude dùng nó để nhận đường dẫn file trạng thái do host ghi (mục 14).

Vì sao manifest là file JSON riêng thay vì một export của module:

1. mdv dựng được thanh tab từ manifest trước khi script của plugin tải xong, nên tab không nhảy vị trí khi trang mở.
2. mdv kiểm tra apiVersion, phiên bản, exposure và quyền file trước khi chạy dòng mã nào của plugin.
3. Contribution ở dạng dữ liệu thì về sau menu, phím tắt và bảng lệnh đọc được mà không cần plugin đã chạy.

## 8. Interface nửa server

Module server export hai hàm:

```js
export async function activate(api) { ... }   // bắt buộc nếu có trường server
export async function deactivate() { ... }    // không bắt buộc
```

### Đối tượng api, phiên bản 1

| Thành phần | Ý nghĩa |
|---|---|
| api.manifest | Manifest đã kiểm tra, chỉ đọc |
| api.options | Object chuỗi từ các --plugin-opt của plugin này |
| api.mdv | { version, root, readOnly, mount, supports(feature) }: phiên bản mdv, thư mục gốc tuyệt đối, cờ --read-only, --prefix, dò tính năng |
| api.subscriptions | Mảng để plugin đẩy Disposable vào; mdv gỡ theo thứ tự ngược khi tắt |
| api.routes.register({ method, path, payload, writes, handler }) | Đăng ký route dưới \<mount\>/api/plugin/\<name\>/\<path\>. method là GET hoặc POST. path khớp ^[a-z0-9-]{1,32}$. payload (mặc định false): nội dung request đi tới agent hay lệnh (mục 13). writes (mặc định true, chỉ có nghĩa với POST): false khai route không ghi file nào của mdv, nên vẫn chạy dưới --read-only. Trả Disposable |
| api.events.emit(type, data, { retain }) | Đẩy sự kiện xuống mọi trang đang mở của plugin này. retain: true thì mdv giữ bản cuối theo (plugin, type) và phát lại cho trang vừa kết nối và cho listener đăng ký sau. type khớp ^[a-z][a-z0-9-.]{0,63}$, bắt đầu bằng "mdv." thì bị từ chối |
| api.host.notify(type, data) | In cho host một dòng trên stdout: tiền tố "mdv-plugin: " rồi JSON một dòng { plugin, type, data }. mdv tự điền plugin, plugin không mạo danh được plugin khác. data không serialize được thì ném lỗi. stdout đã đóng thì bỏ qua |
| api.files.resolve(rel) | Promise của đường dẫn tuyệt đối (realpath) của rel trong thư mục gốc, qua safeResolve. Reject PathError nếu thoát gốc |
| api.log.info, warn, error | In ra stderr kèm tiền tố tên plugin. Không bao giờ in ra stdout, để stdout chỉ có dòng của mdv và dòng của host.notify |

### Handler của route

1. Nhận { body, query }. body luôn là object thường: POST không có body thì {}; body là null, mảng, số hay chuỗi thì mdv trả 400 trước khi gọi handler. query là object chuỗi, khoá lặp lấy giá trị cuối.
2. Trả về giá trị JSON thì mdv gửi 200; trả undefined thì 204.
3. Ném lỗi có trường status trong khoảng 400 đến 599 và message: mdv gửi đúng status đó với message. Lỗi khác: 500 với nội dung cố định "Plugin error", chi tiết in ra stderr. Stack trace không bao giờ xuống trang.
4. Plugin không nhận req và res thô: mdv giữ phần đọc body, giới hạn kích thước (64 KiB), parse và ghi response, để mọi route đi qua cùng một chỗ kiểm tra.

## 9. Interface nửa trang

Module client export:

```js
export async function activate(ctx) { ... }   // bắt buộc nếu có trường client
export function deactivate() { ... }          // không bắt buộc, không được đảm bảo chạy khi đóng trang
```

### Đối tượng ctx

Cột "Bản" ghi 1 cho phần làm ngay, "đặt chỗ" cho phần đã có tên. Thành phần đặt chỗ có mặt trên ctx nhưng ctx.mdv.supports trả false cho nó, và gọi nó trả null.

| Thành phần | Bản | Ý nghĩa |
|---|---|---|
| ctx.subscriptions | 1 | Mảng Disposable, gỡ theo thứ tự ngược khi plugin tắt |
| ctx.mdv | 1 | { version, apiVersion, readOnly, supports(feature) } |
| ctx.views.registerProvider(viewId, provider) | 1 | Đăng ký provider dựng view. Trả Disposable |
| ctx.commands.register(id, handler) | 1 | Đăng ký handler cho command. Trả Disposable |
| ctx.commands.execute(id, ...args) | 1 | Chạy command của bất kỳ plugin nào, trả Promise kết quả |
| ctx.document | 1 | Tài liệu đang mở, xem bảng dưới |
| ctx.server.call(path, body, query) | 1 | POST route của chính plugin. Gửi {} khi body undefined. Resolve JSON, resolve undefined khi 204, reject Error có trường status khi không phải 2xx |
| ctx.server.get(path, query) | 1 | GET route của chính plugin, cùng luật trả về |
| ctx.server.on(type, fn) | 1 | Nghe sự kiện plugin này emit. Có bản retain của type đó thì fn được gọi ngay với bản đó. Trả Disposable |
| ctx.server.state, onDidChangeState(fn) | 1 | connecting (mặc định, tới khi luồng sự kiện mở lần đầu), connected, disconnected |
| ctx.ui.toast(text, { level }) | 1 | Thông báo ngắn ở góc trang, tự ẩn sau 4 giây. mdv chưa có thành phần toast; bản 1 thêm nó |
| ctx.storage.get(key), set(key, value) | 1 | JSON trong localStorage, khoá có tiền tố riêng của plugin |
| ctx.theme | 1 | { kind: light hoặc dark, baseSheet, onDidChange(fn) } |
| ctx.decorations.tree.register(provider) | đặt chỗ | provider.decorate(path) trả { badge, tooltip, level } hoặc null cho từng dòng cây file |
| ctx.menus | đặt chỗ | Không có hàm: menu khai trong manifest (contributes.menus), tham chiếu command |

### Provider và đối tượng view

provider là { resolve(view), resolveEarly }. resolveEarly (mặc định false) xin dựng view ngay sau activate thay vì lần đầu tab được chọn, dùng cho view cần nhãn trạng thái từ đầu. resolve nhận:

| Thành phần | Ý nghĩa |
|---|---|
| view.id, view.container | Id và container của view |
| view.root | Shadow root (mode open) riêng của view. Plugin dựng DOM tùy ý ở đây |
| view.visible, view.onDidChangeVisibility(fn) | View có đang hiện không: tab đang chọn và dock đang mở |
| view.setBadge({ summary, detail, level }) | summary: chữ trạng thái, tối đa 40 ký tự, được trình đọc màn hình báo khi đổi. detail: phần phụ thay đổi liên tục (thời gian chạy), không được báo. level: ok, attention, critical, hoặc null. mdv vẽ lại nhãn tối đa một lần mỗi giây |
| view.reveal({ focus }) | Chọn tab này, mở dock nếu đang thu gọn, đưa focus vào panel nếu focus là true |

### Đối tượng ctx.document

| Thành phần | Ý nghĩa |
|---|---|
| path | Đường dẫn tương đối của file đang mở, hoặc null |
| mode | view hoặc edit |
| isDirty | Buffer có thay đổi chưa lưu |
| isComposing | Khung soạn comment đang mở với chữ chưa lưu |
| selection() | { text, startLine, endLine } của vùng đang bôi trong tài liệu, hoặc null. text bỏ phần chữ tài liệu tự ẩn đi, như quote của comment |
| onDidChange(fn) | Gọi khi path, mode, isDirty hoặc isComposing đổi, với cả bốn giá trị. Trả Disposable |
| open(path, { anchor }) | Mở một file trong trang như khi bấm trong cây. anchor là slug tiêu đề như trong URL của mdv. Promise resolve true khi đã mở, false khi người đọc huỷ ở hộp hỏi buffer chưa lưu |
| save() | Lưu buffer như Ctrl+S. Không dirty thì resolve ngay. Reject khi không có file mở, khi lưu lỗi (xung đột phiên bản) hoặc dưới --read-only |

Mọi thứ ghi lên DOM từ dữ liệu của plugin (nhãn tab, summary, toast) đi qua textContent, không qua innerHTML.

## 10. Theme và hướng dẫn CSS cho plugin

### Token

mdv khai bộ biến CSS sau trên :root, đổi giá trị theo theme sáng và tối. Biến CSS xuyên qua shadow DOM, nên view dùng trực tiếp. Đây là các tên được cam kết; các biến nội bộ đang có (--bg, --fg, --accent...) vẫn là nội bộ và có thể đổi.

| Token | Ánh xạ hiện tại hoặc giá trị mới |
|---|---|
| --mdv-bg, --mdv-bg-pane, --mdv-bg-code | --bg, --bg-pane, --bg-code |
| --mdv-fg, --mdv-fg-muted | --fg, --fg-muted |
| --mdv-border, --mdv-hover | --border, --hover |
| --mdv-accent, --mdv-accent-bg | --accent, --accent-bg |
| --mdv-ok, --mdv-attention, --mdv-critical | Mới, dùng cho ba mức trạng thái |
| --mdv-font-ui, --mdv-font-mono | Font giao diện và font mã của trang |
| --mdv-radius, --mdv-space-1 đến --mdv-space-4 | Bo góc và bốn bậc khoảng cách |

### Stylesheet cơ bản

ctx.theme.baseSheet là một CSSStyleSheet dựng sẵn. View chọn dùng bằng view.root.adoptedStyleSheets = [ctx.theme.baseSheet, sheetRiêng]. Nó định nghĩa các class: mdv-button, mdv-button--primary, mdv-button--danger, mdv-input, mdv-textarea, mdv-row, mdv-stack, mdv-muted, mdv-status--ok, mdv-status--attention, mdv-status--critical. Các class này cũng thuộc cam kết.

### Ràng buộc do Content-Security-Policy của trang

1. Không dùng thuộc tính sự kiện inline (onclick="...") và không chèn thẻ script: chúng không chạy. Gắn sự kiện bằng addEventListener.
2. Không dùng eval, new Function, setTimeout với chuỗi.
3. Style inline và thẻ style trong shadow root thì được.
4. Script của plugin chỉ được nạp từ thư mục plugin, qua đường /plugin/\<name\>/ mà mdv đưa vào script-src (mục 11). Ảnh từ xa được, theo luật img-src của trang.

Nội dung trong view render sai, vỡ bố cục hay xấu là việc của plugin. mdv chỉ đảm bảo view nằm trong vùng của nó (shadow root, kích thước panel) và lỗi JavaScript qua ctx được khoanh lại (mục 11).

## 11. Vòng đời và lỗi

### Server: nạp plugin

mdv làm lần lượt cho từng --plugin. Plugin nào sai thì mdv từ chối khởi động (exit code 2) và in lý do ra stderr, dòng bắt đầu bằng "plugin \<name\>: ":

1. Đọc và kiểm tra manifest theo bảng mục 7.
2. Kiểm tra apiVersion nằm trong tập mdv hỗ trợ, và phiên bản mdv thoả điều kiện mdv của manifest.
3. Kiểm tra quyền file và điều kiện exposure (mục 13).
4. Import module server và gọi activate(api), chờ tối đa 10 giây. Trong lúc đó server chưa listen, nên trang không thấy plugin nửa vời.

mdv dừng hẳn thay vì chạy thiếu plugin vì host dựa vào plugin: một mdv chạy thiếu plugin trông như bình thường nhưng mất chức năng mà không ai biết. Host có trách nhiệm chạy lại mdv không có plugin nếu muốn (mục 14 mô tả cách dock làm).

Khi server đóng: gọi deactivate() (tối đa 3 giây), rồi gỡ api.subscriptions theo thứ tự ngược. Route bị gỡ thì request mới nhận 404, request đang chạy được làm xong.

### Server: phục vụ plugin cho trang

1. /api/config có thêm trường plugins: mảng { name, displayName, version, contributes, client }. client là đường dẫn tương đối với mount (dạng plugin/\<name\>/client.js), trang dựng URL bằng cùng cách app.js dựng URL của API, nên chạy đúng dưới --prefix. Không có trường client thì client là null.
2. /api/config có thêm trường pluginArgs: các cờ --plugin và --plugin-opt của lần chạy này, để màn hình offline dựng lệnh chạy lại đầy đủ.
3. \<mount\>/plugin/\<name\>/\<đường dẫn\> phục vụ file trong thư mục plugin, qua safeResolve với gốc là thư mục plugin. Chỉ các đuôi .js, .mjs, .css, .json, .svg, .png, .webp; đuôi khác 404. File .js và .mjs mang Content-Type text/javascript. Client import được module cạnh nó bằng đường dẫn tương đối.
4. script-src của trang có thêm nguồn http://\<host\>\<mount\>/plugin/ khi có plugin, cạnh nguồn /static/ đang có. Không thêm 'self'.
5. Sự kiện plugin đi chung kết nối /api/events mà trang đang giữ, dưới tên sự kiện plugin, mỗi sự kiện mang { plugin, type, data }. Không mở thêm kết nối: HTTP/1.1 giới hạn khoảng 6 kết nối mỗi origin, một kết nối thêm cho mỗi tab làm từ tab thứ ba trở đi request bắt đầu treo. /api/events nhận thêm cách gọi không có path, cho trang chưa mở file nào. Kết nối mới nhận trước các sự kiện retain.

### Trang: kích hoạt

1. app.js đọc /api/config, dựng dock và tab từ contributes. Nhãn tab lúc này chỉ có tiêu đề.
2. Với mỗi plugin có client: import(), gọi activate(ctx), chờ tối đa 5 giây.
3. Activate ném lỗi hoặc quá hạn: plugin vào trạng thái lỗi. Mọi Disposable của nó bị gỡ ngay. Mọi view của nó hiện panel "Plugin \<displayName\> không khởi động được" kèm message, nhãn mức critical. Promise activate có chạy tiếp và gọi đăng ký sau đó thì nhận Disposable rỗng, không có tác dụng. Plugin khác chạy bình thường.
4. View được dựng lười: provider.resolve chỉ chạy lần đầu tab đó được chọn và dock đang mở, trừ provider khai resolveEarly. Trước khi resolve, nhãn tab chỉ có tiêu đề.
5. Nửa trang tắt khi trang đóng hoặc khi plugin vào trạng thái lỗi. Không có thao tác tắt plugin giữa chừng trong bản 1.

### Tình huống biên và hành vi

| Tình huống | Hành vi |
|---|---|
| Hai --plugin cùng name | Từ chối khởi động |
| View hoặc command có id không bắt đầu bằng \<name\>. | Từ chối khởi động |
| container không phải dock, right-pane, left-pane | Từ chối khởi động (gõ sai thì báo ngay, khác với container đặt chỗ vốn ẩn có chủ ý) |
| View khai cho container đặt chỗ | Không hiện, không lỗi |
| View khai mà plugin không có trường client | Panel hiện ngay "Plugin không có nửa trang", không chờ |
| Tab được mở khi provider chưa đăng ký | Panel hiện "Đang tải"; quá 5 giây sau activate vẫn chưa có thì hiện "Plugin không dựng view này" |
| registerProvider hoặc commands.register với id không có trong manifest | Ném lỗi |
| Đăng ký lần hai cùng id khi lần đầu chưa dispose | Ném lỗi |
| routes.register trùng method và path | Ném lỗi |
| routes.register với payload true khi điều kiện mục 13 không đạt | Ném lỗi, nên activate hỏng và mdv từ chối khởi động |
| commands.execute với id chưa đăng ký, hoặc của plugin đang lỗi | Reject Error có name là CommandNotFound |
| commands.execute khi plugin chủ command chưa activate xong | Chờ activate xong rồi chạy; plugin đó lỗi thì reject như dòng trên |
| Provider bị dispose sau khi view đã resolve | Shadow root bị xoá nội dung, panel hiện "Plugin không dựng view này" |
| Plugin gọi api.events.emit với type bắt đầu bằng "mdv." | Ném lỗi |

### Trang: lỗi khi chạy

1. Mọi callback plugin đưa cho ctx (provider, handler của command, listener của sự kiện) được mdv bọc try/catch, kể cả Promise bị reject.
2. Lỗi trong resolve: panel của view đó hiện lỗi, view khác không ảnh hưởng.
3. Lỗi trong callback khác: in console kèm tên plugin; lần đầu tiên hiện toast "Plugin \<displayName\> gặp lỗi". Plugin không bị tắt.
4. Lỗi do plugin tự gắn listener bằng addEventListener trên DOM của nó thì mdv không bắt được; đó là việc của plugin.

### Trang: mất và có lại kết nối

1. Luồng sự kiện đứt: ctx.server.state chuyển disconnected, trang tự nối lại với độ trễ tăng dần (1, 2, 4, tối đa 10 giây).
2. Nối lại được: state chuyển connected, listener nhận lại các sự kiện retain. Server có thể đã chạy lại, nên plugin coi sự kiện retain là trạng thái hiện tại.
3. Nối lại xong, trang đọc lại /api/config. Danh sách plugin (name và version) khác lần trước thì trang hiện banner "Plugin của mdv đã đổi, tải lại trang", vì client cũ đang chạy có thể không khớp server mới.
4. Server dừng hẳn: màn hình offline có sẵn hiện như hiện nay. Lệnh chạy lại trên màn hình đó có thêm pluginArgs.

## 12. Tiến hoá phiên bản

1. apiVersion là số nguyên, chỉ tăng khi đổi hay bỏ hành vi của một thành phần đã có. Thêm thành phần, thêm container, thêm decorator là thay đổi cộng thêm, giữ apiVersion.
2. mdv hỗ trợ một tập apiVersion. Khi lên apiVersion mới, mdv giữ bản cũ song song ít nhất một bản minor của mdv, in cảnh báo khai tử ra stderr khi nạp plugin dùng bản cũ.
3. Tính năng cộng thêm có tên cố định, dò bằng supports(tên) ở cả api.mdv và ctx.mdv. Plugin dùng một tính năng cộng thêm thì phải dò trước; mdv không bảo đảm thành phần chưa được dò có mặt. Bản 1 trả true cho: container:dock, document.save, document.open, document.selection, document.isComposing, ui.toast. Đặt chỗ: container:right-pane, container:left-pane, decorations:tree, menus, keybindings, palette.
4. Tính năng thử nghiệm mang tên bắt đầu bằng "experimental.". Plugin phải khai tên đó trong trường experimental của manifest mới dùng được. Tính năng thử nghiệm đổi được ở bất kỳ bản nào mà không tăng apiVersion.
5. Tên dành riêng: type sự kiện bắt đầu bằng "mdv.", id view và command không có tiền tố \<name\>. của plugin, plugin tên "mdv".
6. Host dò trước khi truyền --plugin bằng lệnh mdv --plugin-api, in một dòng JSON { apiVersions, features }. mdv cũ không có lệnh này thì exit khác 0, host coi như không hỗ trợ plugin. --help liệt kê --plugin kèm cảnh báo: plugin chạy với toàn quyền của mdv.

## 13. Bảo mật

### Mức tin cậy

Plugin được tin như chính lệnh mdv. Nửa server chạy trong process mdv với toàn quyền của user. Nửa trang chạy cùng origin với app.js. mdv không cô lập plugin: node:vm không phải ranh giới bảo mật, còn iframe sandbox và worker không quyền đổi lấy chi phí như Figma (mục 3) cho một plugin mà chính user chọn chạy.

Ranh giới bảo mật nằm ở ba chỗ: ai quyết định nạp plugin, ai gọi được route của plugin, và nội dung tài liệu có chạy được script hay tác động lên trang không.

### Bên tấn công và tài sản

| Bên tấn công | Với tới mdv bằng cách nào |
|---|---|
| Trang web lạ mở cùng trình duyệt | Gửi request tới 127.0.0.1:\<cổng\>, hoặc DNS rebinding |
| Nội dung markdown độc hại | File trong thư mục mdv phục vụ: tài liệu đối tác, file tải về, câu trả lời của Claude có trích nội dung lạ |
| Người cùng mạng | Khi mdv bind địa chỉ không phải loopback, hoặc đứng sau tunnel với --allow-host |
| User khác trên cùng máy | Kết nối tới cổng loopback, như mọi user trên máy; ghi vào thư mục plugin hay thư mục cha của nó khi quyền cho phép; tạo trước thư mục dùng chung dưới /tmp |
| Process khác của cùng user | Không phòng được: nó đã có mọi quyền mdv có |

Tài sản giá trị nhất mà plugin Claude thêm vào là quyền gửi prompt vào Claude Code dưới danh nghĩa user. Claude chạy được lệnh shell, nên ai gửi được prompt là điều khiển được máy.

Trong tài liệu này, loopback nghĩa là --host là 127.0.0.1, ::1 hoặc localhost.

### Điều kiện nạp

1. Plugin chỉ đến từ cờ --plugin. Không có file cấu hình trong thư mục gốc, không biến môi trường, không route nạp plugin.
2. Thư mục plugin phải nằm ngoài thư mục gốc, so bằng phép so phân đoạn sau realpath như safeResolve.
3. Trên Linux và macOS, manifest, mọi file plugin trỏ tới và mọi thư mục từ thư mục plugin lên tới / phải:
   - thuộc về user đang chạy mdv hoặc root;
   - không ghi được bởi others;
   - không ghi được bởi group, trừ khi group đó là group riêng của user: gid bằng gid chính của process và /etc/group không liệt kê thành viên nào khác. Ubuntu mặc định umask 0002 với group riêng cho từng user, nên thư mục ~/.claude có mode 775; chặn mọi bit ghi của group sẽ chặn chính plugin của dock.
4. Không kiểm tra POSIX ACL. Ai được cấp quyền ghi bằng ACL lên thư mục cha của plugin thì thay được plugin. Giới hạn này được ghi nhận, không được che.
5. Windows bỏ qua điều kiện 3.

### Exposure và route payload

1. exposure local (mặc định): mdv từ chối nạp plugin khi bind không phải loopback, hoặc khi có --allow-host.
2. exposure network: nạp được khi mdv mở ra mạng, nhưng mdv đòi --password.
3. Route khai payload: true chỉ đăng ký được khi mdv bind loopback và không có --allow-host, bất kể exposure. Plugin không khai bỏ được điều kiện này.

Các điều kiện này chặn cấu hình nhầm (ví dụ chạy mdv qua tunnel mà quên plugin Claude đang nạp). Chúng không chặn được một plugin cố ý nói dối về route của nó, vì plugin đã chạy toàn quyền.

### Khoá trên route của plugin

Route POST mang đủ khoá của lệnh ghi file, cùng thứ tự với handleWrite:

1. Host, chặn DNS rebinding.
2. Phiên đăng nhập khi có --password; không có --password thì cookie đổi từ token trong liên kết mdv in ra (đã có trong mã, xem dưới).
3. --read-only: từ chối, trừ route khai writes: false.
4. Origin phải là của chính trang, thiếu Origin thì từ chối. Chặn CSRF.
5. Content-Type application/json. Form HTML không gửi được kiểu này.
6. Body tối đa 64 KiB.

Route GET mang khoá Host và mật khẩu như mọi GET của mdv, và không được gây tác dụng phụ.

Khoá Origin và Content-Type chỉ chặn được trình duyệt. User khác trên máy dùng curl đặt được cả hai header, nên cái chặn họ là token: không có --password thì mdv sinh một token mỗi lần chạy, in nó trong liên kết, trang đổi nó lấy cookie HttpOnly, và mọi request thiếu cookie nhận 401. Host chạy lại mdv (như dock) đặt MDV_TOKEN để giữ một token, nên tab đang mở vẫn dùng được. Plugin không cần token riêng: route của plugin đi sau cùng cổng kiểm tra cookie đó. Script chạy trong trang thì dùng được cookie như app.js, nên chỗ phải đóng với nó vẫn là chặn script lạ chạy trong trang.

### Tài liệu tác động lên trang (đã đóng)

Đã đóng trong mã, trước khi có plugin:

1. Content-Security-Policy của trang chỉ cho script từ \<mount\>/static/ và script inline của chính trang (theo hash). Không dùng 'self', vì 'self' tin cả /files và một iframe srcdoc trong tài liệu kế thừa policy của trang mà frame-src không chặn. Frame và object bị cấm, trang không cho nhúng vào frame.
2. Ba thẻ tác động lên cả trang được hiện dưới dạng chữ: style (đổi giao diện nút của mdv), meta (refresh đưa trang đi nơi khác), link.
3. #doc có contain: paint: phần tử fixed trong tài liệu không thoát khỏi khung, không phủ được nút bên ngoài. Thẻ mang thuộc tính đưa phần tử lên top layer (popover, popovertarget, interestfor, command, commandfor) cũng hiện dưới dạng chữ, vì top layer nằm trên mọi z-index và ngoài contain: paint.
4. Chữ tài liệu tự ẩn bằng style= (cỡ 0, trong suốt, đẩy ra ngoài khung) không vào quote của comment và không vào ctx.document.selection().
5. File từ /files mang Content-Security-Policy sandbox, trừ PDF. Tên ảnh là symlink tới loại file khác bị từ chối khi không có --serve-all. Dưới --serve-all, file không phải ảnh, PDF hay .txt được gửi dạng tải về với kiểu application/octet-stream. Mọi response có nosniff.

Rủi ro còn lại: tài liệu vẫn dùng được HTML thường và style= trong khung của nó. Nó có thể hiện ảnh từ xa (lộ việc tài liệu được mở), tô chữ trùng màu nền (lọt qua bộ lọc chữ ẩn, nên khung soạn comment luôn hiện quote trước khi lưu), và dựng phần tử giả giao diện bên trong khung tài liệu.

### Hệ quả cho người viết plugin

1. Route nhận ý định (gửi comment, dừng) để payload false: kẻ gọi được chỉ kích hoạt được việc user đã chuẩn bị.
2. Route nhận nội dung đi tới agent hay lệnh (prompt) phải khai payload true.
3. Nội dung lấy từ tài liệu (tên file, tiêu đề, quote, vùng chọn) là dữ liệu không đáng tin. Đưa vào prompt thì ép về một dòng hoặc đánh dấu rõ là trích dẫn, không ghép trần.

## 14. Plugin Claude của dock

### Đặt ở đâu và host nạp thế nào

1. Dock chạy mdv với MDV_TOKEN cố định suốt phiên (đã có trong mã), nên mdv chạy lại không làm trang mất quyền và không làm dock mất liên lạc với trang.
2. Plugin nằm trong mod dock, thư mục mdv-plugin/ gồm mdv-plugin.json, server.js, client.js. Dock tìm thư mục mod qua $.plugin.root của engine.
3. Trước khi spawn mdv, dock chạy mdv --plugin-api. Có apiVersion 1 trong kết quả thì truyền --plugin \<thư mục\> --plugin-opt claude.status=\<đường dẫn file trạng thái\>. Không có thì chạy như hiện nay, chỉ có nút gửi trong CLI.
4. mdv thoát mã 2 với dòng stderr bắt đầu bằng "plugin claude: ": dock chạy lại mdv không có --plugin và hiện lý do trên tab MDV. Người dùng mất nút trên web, không mất mdv.

### Trạng thái phiên và nguồn của từng trạng thái

Dock tính trạng thái từ sự kiện của engine. Các sự kiện dưới đây có trong file kiểu của engine mod; cột cuối ghi đã chạy thử hay chưa.

| Trạng thái | summary | level | Vào khi | Ra khi | Đã chạy thử |
|---|---|---|---|---|---|
| Rảnh | Sẵn sàng | ok | Phiên bắt đầu; người đọc mở câu trả lời mới; lượt bị dừng | turn.start của vòng lặp chính | Chưa |
| Đang chạy | Đang chạy (detail: 1m20s) | null | turn.start của vòng lặp chính (agentId không có) | session.state chuyển waiting; turn.complete; turn.abort | Chưa |
| Chờ bạn trong CLI | Chờ bạn trong CLI | attention | session.state có status waiting (hộp duyệt quyền hoặc câu hỏi đang mở) | session.state trở lại busy; turn.complete | Chưa |
| Xong, chờ bạn | Xong, chờ bạn | attention | turn.complete của vòng lặp chính | Người đọc mở lastReply (ctx.document.path bằng lastReply); gửi prompt mới | Chưa |
| Mất kết nối với Claude Code | Mất kết nối | critical | File trạng thái không có, hoặc updatedAt cũ hơn 10 giây | File trạng thái được cập nhật | Thuộc thiết kế này |
| Mất kết nối với mdv | Mất kết nối với mdv | critical | ctx.server.state là disconnected | state trở lại connected | Thuộc thiết kế này |

Agent nền không làm trạng thái thành "Đang chạy": session.state báo busy cả khi agent nền chạy, nên dock dùng turn.start và turn.complete của vòng lặp chính cho trạng thái chạy, chỉ dùng session.state để biết waiting.

Busy, dùng cho khoá gửi: trạng thái là Đang chạy hoặc Chờ bạn trong CLI, hoặc dock đang xử lý một lần gửi khác.

### Panel

1. Dòng trạng thái: chấm màu theo level, summary, detail.
2. Ô prompt nhiều dòng. Ctrl+Enter gửi, như khung soạn comment của mdv. Nút Gửi khoá khi busy và trong lúc chờ kết quả của lần gửi trước.
3. Nút Dừng, chỉ hiện khi Đang chạy.
4. Khối comment:
   - "Gửi N comment": N là số comment chưa gửi trên mọi file của phiên (câu trả lời và file theo dõi), dock đếm trên đĩa.
   - Khi tài liệu đang mở dirty: "Lưu và gửi comment" (không có N, vì comment trong buffer chưa lưu chưa được đếm). Bấm thì ctx.document.save() rồi gửi.
   - Khi ctx.document.isComposing: nút khoá, nhãn "Đang soạn comment".
   - N bằng 0 và không dirty: khối ẩn.
5. Lượt xong: tab hiện liên kết "Câu trả lời mới" mở lastReply bằng ctx.document.open. Không tự chuyển trang, vì người đọc có thể đang đọc hoặc sửa file khác.
6. Kết quả của một lần gửi hiện bằng toast, chỉ ở tab trình duyệt đã gửi (so id).

### Luồng dữ liệu

```mermaid
sequenceDiagram
  participant P as Trang - view Claude
  participant S as mdv - nửa server plugin Claude
  participant D as Mod dock trong Claude Code
  P->>S: POST api/plugin/claude/prompt {text}
  S->>S: host còn sống? không thì 503
  S-->>P: 202 {id}
  S->>D: dòng stdout mdv-plugin {type prompt, data {id, text}}
  D->>D: busy thì từ chối, rảnh thì prompt.submit asUser và chờ kết quả
  D->>S: ghi file trạng thái (file tạm rồi rename), lastRequest {id, result, reason}
  S->>S: đọc lại file mỗi 500ms, nội dung đổi thì emit status retain
  S-->>P: sự kiện status, trang thấy lastRequest.id của mình
```

1. Route của plugin:

   | Route | Method | payload | writes | Body | Trả về |
   |---|---|---|---|---|---|
   | prompt | POST | true | false | { text }, tối đa 32 KiB | 202 { id } |
   | send-comments | POST | false | false | không | 202 { id } |
   | stop | POST | false | false | không | 202 { id } |
   | status | GET | | | | Bản status hiện tại |

2. Host còn sống nghĩa là file trạng thái có và updatedAt trong 10 giây gần nhất. Không thì ba route POST trả 503 "Không có Claude Code nối với mdv này", vì không ai đọc stdout để nhận yêu cầu.
3. Server cấp id (chuỗi ngẫu nhiên) cho mỗi yêu cầu và đưa vào data của dòng stdout. Trang khoá nút từ lúc bấm tới khi status có lastRequest.id bằng id của mình, hoặc quá 15 giây thì hiện "Không nhận được phản hồi từ Claude Code".
4. Dock đọc stdout của mdv theo dòng:
   - chỉ đưa phần có stream là stdout vào bộ đệm dòng; stderr vẫn được giữ trong biến chẩn đoán để hiện lý do khi mdv dừng;
   - bộ đệm là biến cục bộ của mỗi lần spawn, nối các mảnh (một dòng có thể vắt qua hai mảnh, một mảnh có thể chứa nhiều dòng), bỏ dòng dài hơn 64 KiB;
   - chỉ xử lý dòng bắt đầu đúng bằng "mdv-plugin: ", parse được, plugin là claude;
   - xử lý yêu cầu ngoài vòng đọc, qua một hàng đợi có khoá dùng chung với nút gửi trong CLI. Vòng đọc không await việc xử lý, và biết mình đã cũ sau restart mdv bằng số thế hệ riêng, không bằng cờ toàn cục.
5. Khoá busy nằm ở dock: prompt và send-comments bị từ chối khi busy, lastRequest.result là rejected kèm reason.
6. prompt.submit được gọi với asUser và không có wait: false, nên kể cả khi lọt khoá, prompt chờ tới khi phiên rảnh chứ không chen vào lượt đang chạy. Dock chờ kết quả của submit: kết quả có drop (hook từ chối, giới hạn của host) thì result là dropped kèm lý do.
7. send-comments chỉ xoá comment khỏi file sau khi submit được nhận. Bị drop thì comment còn nguyên trong file.
8. stop gọi $.turn.abort({ turnId }) với turnId lấy từ turn.start của vòng lặp chính.
9. File trạng thái: đường dẫn do dock chọn và truyền qua --plugin-opt claude.status. Dock đặt nó trong thư mục .orig của phiên, thư mục bắt đầu bằng dấu chấm nên không hiện trong cây và không đánh thức watcher. Thư mục phiên nằm cạnh file transcript, chỉ user ghi được; không đặt dưới /tmp, nơi user khác tạo trước được thư mục cha rồi tráo file trạng thái hay bản gốc .orig. Nội dung: { updatedAt, hostPid, state, turnStartedAt, pendingComments, lastReply, lastRequest: { id, type, result, reason } }. Dock ghi lại mỗi 2 giây kể cả khi không có gì đổi (để updatedAt làm nhịp sống), ghi file tạm rồi đổi tên vì $.fs.write của engine không ghi nguyên tử còn $.fs.rename thì có. Ngay lần đầu (state Rảnh, pendingComments 0) cũng ghi.
10. lastReply là đường dẫn tương đối trong thư mục gốc của mdv. Ngoài gốc thì dock để null và tab không hiện liên kết.

### Điều kiện đã có ở dock

Dock chỉ gửi dòng comment không có trong bản gốc .orig, so sau khi cắt khoảng trắng, đếm theo số lần xuất hiện, và không gửi comment của file thiếu bản gốc. Đường dẫn file chứa ký tự điều khiển bị từ chối, đường dẫn và câu mở đầu được ép về một dòng khi ghép prompt. Nhờ vậy nút gửi trên web không gửi được dòng comment cài sẵn hay dòng chèn qua tên file.

## 15. Phạm vi bản 1 và lộ trình

| Phần | Bản 1 | Sau |
|---|---|---|
| Manifest, --plugin-opt, --plugin-api, kiểm tra nạp, quyền file, exposure | Có | |
| Interface server (mục 8) | Đủ | |
| Container dock, UX mục 6, sửa handler bàn phím cho shadow DOM | Có | |
| ctx: views, commands (register, execute), document, server, ui.toast, storage, theme | Có | |
| Token và stylesheet cơ bản | Có | |
| Plugin Claude của dock | Có | Chọn model, fast mode, usage |
| Container right-pane, left-pane | Đặt chỗ | Khi có plugin thật cần |
| Decorator cây file | Đặt chỗ | Ca F1 |
| Menu, phím tắt, bảng lệnh cho command | Đặt chỗ | Ca F4, F5 |

Thứ tự làm bản 1:

1. Lõi server: manifest, --plugin-api, --plugin-opt, kiểm tra nạp, routes, events đi chung /api/events, host.notify, phục vụ file plugin, script-src thêm /plugin/. Sau bước này dock gọi được plugin bằng curl.
2. Trang: dock container, ctx, toast, token, stylesheet, sửa handler bàn phím, bắt lỗi, đọc lại config khi nối lại. Kiểm tra bằng plugin mẫu.
3. Plugin Claude và phần dock: dò --plugin-api, chạy lại không plugin khi mdv từ chối, đọc stdout theo dòng, hàng đợi xử lý, file trạng thái có nhịp sống, khoá busy, abort, chờ kết quả submit.

## 16. Kiểm thử và công cụ cho người viết plugin

1. Repo có examples/plugins/hello: manifest, server có một route và một sự kiện retain, client có một view trong dock và một command. Đây vừa là ví dụ cho người viết plugin vừa là fixture của test.
2. createApp nhận thêm plugins (mảng { dir, options }), helper launch của e2e cũng vậy.
3. Test server (node:test, dùng http.request cho các khoá vì fetch bỏ header Origin):
   - từng dòng của bảng tình huống biên mục 11 có phía server;
   - từng điều kiện nạp sai làm mdv từ chối, gồm quyền file dưới umask 0002 với group riêng (phải nạp được) và group có thành viên khác (phải từ chối);
   - từng khoá của route POST, writes: false chạy dưới --read-only;
   - route payload bị từ chối khi có --allow-host hoặc bind không phải loopback;
   - body rỗng thành {}, body null hoặc mảng thì 400; lỗi handler thành 500 không lộ stack;
   - host.notify in đúng một dòng khi data có ký tự xuống dòng;
   - sự kiện retain được phát lại cho kết nối mới;
   - phục vụ file plugin không đi ra ngoài thư mục plugin; script-src có /plugin/ và không có 'self';
   - mdv --plugin-api in đúng JSON.
4. Test trình duyệt (Playwright):
   - không có plugin thì không có dock; tab hiện từ manifest trước khi client tải xong;
   - resolve lười và resolveEarly; bảng tình huống biên phía trang;
   - ctx.server.on đăng ký sau khi sự kiện retain đã tới vẫn nhận được nó;
   - gõ "e[/c" và Esc trong ô nhập của view không kích hoạt phím tắt nào của mdv;
   - phím \` và Esc của dock; khoảng đệm đáy theo chiều cao dock;
   - token đổi theo theme; mất kết nối rồi nối lại nhận lại status; danh sách plugin đổi sau khi nối lại thì hiện banner;
   - mở ba tab trình duyệt cùng lúc, request ở tab thứ ba không treo.
5. Test dock:
   - dòng stdout bị cắt giữa hai mảnh vẫn được ghép; mảnh stderr chen giữa không làm hỏng dòng stdout; dòng quá dài bị bỏ;
   - restart mdv trong lúc đang xử lý một yêu cầu không đẩy tab vào trạng thái lỗi;
   - prompt bị từ chối khi busy, kể cả khi đang waiting; agent nền không làm busy;
   - submit bị drop thì comment còn trong file và lastRequest.result là dropped;
   - stop gọi abort với đúng turnId;
   - mdv thoát mã 2 vì plugin thì dock chạy lại không có --plugin.

## 17. Câu hỏi mở

1. Interface bản 1 có ghi vào README không, hay ghi là thử nghiệm và chỉ tài liệu hoá trong docs/ tới khi mdv lên 1.0? mdv là gói npm public, ghi vào README là cam kết với người ngoài, nhưng docs/ không nằm trong gói npm nên người viết plugin chỉ đọc được trên repo.
2. Prompt gửi từ trang có đánh dấu nguồn không? Bản này gửi nguyên văn, như user gõ trong CLI. Đánh dấu thì transcript phân biệt được lời gõ ở CLI và ở trình duyệt, đổi lại prompt có thêm chữ.
