# Smart Parking System
Smart Parking System - ESP32, Firebase and Web Dashboard  
Lớp học phần: Đồ án chuyên ngành Cơ điện tử  
Mã lớp học phần: EMA3148 3

**Thành viên nhóm:**
- Trịnh Quang Năng - 23021315
- Nguyễn Thế Phong - 23021321
- Nguyễn Thành Lộc - 23021303

# Hệ Thống Quản Lý Bãi Đỗ Xe Thông Minh (Smart Parking System)

Hệ thống quản lý bãi đỗ xe tự động ứng dụng **IoT (ESP32 + Arduino Uno R3)**, **Cơ sở dữ liệu thời gian thực (Firebase Realtime Database)** và **Thị giác máy tính nhận diện biển số xe (YOLO ALPR)**. Hệ thống tự động hóa quy trình kiểm soát phương tiện ra/vào bằng xác thực đa yếu tố (Thẻ từ RFID kết hợp đối chiếu biển số thực tế), giám sát chỗ đỗ trực quan và cảnh báo an toàn cháy nổ.

---

## Tính Năng Nổi Bật

* **Kiểm soát ra/vào tự động đa yếu tố:** Kết hợp quẹt thẻ từ **RFID (RC522)** và nhận diện biển số qua **Camera AI (YOLO)**.
  * **Thẻ Cư dân:** Bắt buộc khớp cả UID thẻ lẫn biển số đã đăng ký trên hệ thống ở cả chiều vào và chiều ra.
  * **Thẻ Khách:** Tự động ghi nhận biển số lúc vào và đối chiếu khớp biển số khi ra; hỗ trợ tạo mã QR thanh toán và xuất hóa đơn/lịch sử CSV.
* **Điều khiển Barrier thông minh & An toàn:**
  * Sử dụng cảm biến hồng ngoại (IR) tại cổng để nhận diện xe tiến tới và giữ thanh chắn mở khi xe đang đi qua.
  * Tự động đóng barrier sau **2 giây** kể từ khi xe đi qua hẳn vùng quét cảm biến.
  * Bảo vệ Servo bằng cơ chế cấp xung PWM độc lập trên từng Timer phần cứng và tự ngắt xung (`detach`) khi đạt góc để chống rung, chống nóng và tránh kẹt cơ khí.
* **Giám sát bãi đỗ & Cảnh báo cháy nổ thời gian thực:**
  * Theo dõi trạng thái 4 vị trí đỗ (`P1` – `P4`) qua cảm biến IR, hiển thị đồng bộ lên màn hình **LCD 20x4 I2C** tại cổng và giao diện Web.
  * Tích hợp cảm biến lửa (`Fire Sensor`) cảnh báo khẩn cấp khi phát hiện sự cố cháy nổ.
* **Đồng bộ đám mây tin cậy & Chống xung đột:**
  * Cơ chế mã phiên (`bootId`, `approachId`) và hàng đợi giao dịch (`pendingMovements`) kết hợp lưu trữ NVS (`Preferences`) trên ESP32 giúp chống trùng lặp lượt quẹt và khôi phục dữ liệu nếu mất mạng giữa chừng.
* **Giao diện Web quản trị toàn diện:**
  * Giám sát trực tiếp camera cổng vào/ra, trạng thái 4 ô đỗ, điều khiển barrier thủ công, quản lý thẻ (tự động điền UID khi quẹt thẻ), thống kê biểu đồ (Chart.js) và xuất báo cáo CSV.

---
