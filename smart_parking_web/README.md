# Chạy SmartParking với ESP32 và YOLO

## 1. Nạp phần cứng

- Arduino Uno dùng sketch `ARDUINO_RFID_DUAL`. ESP32 dùng sketch `ESP32_SMART_PARKING`.
- Điền `WIFI_SSID`, `WIFI_PASSWORD` và `USER_PASSWORD` ở đầu sketch ESP32 bằng thông tin thiết bị của bạn. Dự án và tài khoản ESP32 đang dùng vẫn xuất hiện trong cấu hình.
- Ba chân theo mã ESP32 và sơ đồ đã cập nhật là servo vào GPIO 18, servo ra GPIO 19 và cảm biến vị trí P4 GPIO 14.
- Nạp sketch ESP32 mới trước khi thử điều khiển bằng web mới. Đóng các tab đang chạy bản web cũ để tránh ghi đè trạng thái.

## 2. Chạy API nhận diện và mở web

Trong thư mục `SmartParking_yolo`, chạy các lệnh sau trên máy mở giao diện:

```powershell
py -3.12 -m pip install -r requirements.txt
py -3.12 -m uvicorn api_server:app --host 127.0.0.1 --port 8000
```

Mở `smart_parking_web/index.html` qua VS Code Live Server, rồi đăng nhập bằng email Firebase của bạn. Tại Trang chủ, kết nối đúng camera cho cổng vào và cổng ra. Khi web báo nhận diện được biển số, quẹt thẻ để thử mở cổng tự động. Màn hình Quản lí thẻ sử dụng lượt quẹt để điền UID vào biểu mẫu.

Thư mục YOLO có thêm chế độ ghi Excel và Firebase qua `smartparking_anpr_optimized.py`. Chỉ chế độ này cần tệp khóa dịch vụ. Nếu dùng, đặt khóa của bạn cạnh `firebase_service.py` trên máy cục bộ. API web nhận ảnh từ trình duyệt và chạy độc lập với chức năng ghi Excel.

## 3. Kiểm tra trạng thái trong Firebase

| Đường dẫn | Vai trò |
|---|---|
| `barriers/in/command`, `barriers/out/command` | Web đọc và gửi lệnh. ESP32 đọc lệnh. |
| `parking/barriers/inSync`, `parking/barriers/outSync` | ESP32 ghi trạng thái điều khiển servo, mã lệnh đã xử lý và thời điểm cập nhật. Web đọc để hiển thị. |
| `parking/barriers/in`, `parking/barriers/out` | ESP32 vẫn ghi giá trị Boolean để tương thích với dữ liệu cũ. |
| `parking/slots` | ESP32 ghi trạng thái bốn ô đỗ. Web đọc. |

Nếu trang chờ ESP32, kiểm tra Serial Monitor ở 115200 baud rồi kiểm tra xem hai nhánh `inSync` và `outSync` có được cập nhật trong Firebase hay không. Nếu Rules trước đây chỉ cấp quyền theo từng đường dẫn, cấp cho tài khoản thiết bị quyền ghi hai nhánh mới và cho tài khoản vận hành quyền đọc hai nhánh đó. Gửi lệnh bằng giao dịch Firebase nên tài khoản vận hành cần quyền đọc và ghi ở hai nhánh `command`. Rules cũng cần chấp nhận các trường mới của lệnh và trường `receivedAt` của sự kiện RFID nếu có khai báo xác thực cấu trúc.

Bấm mở một cổng khi khu vực thử trống. Giao diện báo chờ xác nhận, cập nhật theo phản hồi ESP32, rồi trở về trạng thái đóng sau khi ESP32 tự đóng. Thử khởi động lại ESP32 và gửi lệnh đầu tiên sau khi web báo trạng thái. Khi ESP32 ngừng báo trạng thái, web hiển thị mất kết nối và khóa nút điều khiển. Trạng thái hiển thị dựa vào thao tác điều khiển servo do ESP32 báo. Để đo vị trí cơ khí của cần chắn, mô hình cần có thêm cảm biến phản hồi vị trí.

Lịch sử RFID được cập nhật sau khi ESP32 xác nhận thực hiện lệnh mở. Nếu cổng đã mở mà cập nhật lịch sử thất bại, giao diện hiện thông báo riêng để người vận hành kiểm tra.

## 4. Dữ liệu khi mất điện

Số xe trong bãi và điều kiện đầy bãi lấy từ các lượt gửi chưa có `exitAt` tại `parking/sessions`. Khi xe vào, web từ chối thẻ hoặc biển số đã có lượt đang mở. Bốn IR chỉ hiển thị tình trạng từng ô. Các lượt gửi cũ tiếp tục được đọc từ Firebase.

- Web lưu lượt hợp lệ đang chờ vào `parking/pendingMovements/<eventId>` trước khi gửi lệnh mở.
- Sau khi ra lệnh cho servo, ESP32 lưu mã lượt vào bộ nhớ flash NVS và gửi `confirmedAt` lên Firebase. Khi có điện và kết nối trở lại, ESP32 gửi lại biên nhận còn trong NVS mà không mở lại barrier theo lệnh cũ.
- Web đọc nhật ký khi đăng nhập và hoàn tất lượt có biên nhận theo mã lượt, tránh tạo thêm phiên trùng khi chạy lại. Lượt chưa rõ kết quả xuất hiện ở Trang chủ sau khoảng 20 giây. Nếu mất điện đúng lúc giữa thao tác servo và ghi NVS, cần kiểm tra xe thực tế trước khi đối chiếu lượt đó. Biên nhận chỉ xác nhận thao tác servo.
- Việc quẹt thẻ khi máy mất điện hoặc chưa kịp gửi lên Firebase cần thực hiện lại. Khi cần một bản sao độc lập, dùng Export JSON ở Firebase Realtime Database trước khi đổi Rules hoặc dọn dữ liệu.

Thiết bị duy nhất dùng `devices/esp32/status`, `devices/esp32/rfid/in` và `devices/esp32/rfid/out`. Các nhóm `cards`, `parking/sessions`, `parking/slots`, `parking/barriers` và `barriers` vẫn được dùng. Tài khoản web cần đọc/ghi nhật ký, đọc các nhánh RFID mới và đọc/ghi từng phiên. Tài khoản ESP32 cần ghi nhánh thiết bị mới và trường `confirmedAt` trong nhật ký. Hãy cấp theo tài khoản hiện có. Chỉ dọn hai nhánh `devices/esp32_gate` và `devices/esp32_slot` sau khi web và ESP32 mới hoạt động.
