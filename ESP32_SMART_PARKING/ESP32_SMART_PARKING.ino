#define ENABLE_USER_AUTH
#define ENABLE_DATABASE

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <FirebaseClient.h>
#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <ESP32Servo.h>
#include <esp_system.h>
#include <ctype.h>
#include <Preferences.h>

// ================= CẤU HÌNH WIFI & FIREBASE =================
#define WIFI_SSID       "PHONE"
#define WIFI_PASSWORD   "10102005"

#define API_KEY         "AIzaSyCC6z6jk-5ift1UEmQdJ6Gag5LIVlkCCew"
#define USER_EMAIL      "esp32gate@gmail.com"
#define USER_PASSWORD   "12345678"
#define DATABASE_URL    "https://smart-parking-78632-default-rtdb.firebaseio.com/"

// ================= ĐỊNH NGHĨA CHÂN KẾT NỐI =================
#define RXD2            16
#define TXD2            17
#define LED_BUILTIN_PIN 2

// 2 Động cơ Servo Barrier (tách riêng góc từng cổng để tinh chỉnh cơ khí)
#define SERVO_IN_PIN      18
#define SERVO_OUT_PIN     19
#define ANGLE_IN_CLOSE    10
#define ANGLE_IN_OPEN     95
#define ANGLE_OUT_CLOSE   0
#define ANGLE_OUT_OPEN    95

// 2 Cảm biến IR tại cổng - Tích cực mức LOW (có xe = LOW)
#define IR_GATE_IN_PIN  25
#define IR_GATE_OUT_PIN 26

// 4 Cảm biến IR vị trí đỗ P1 -> P4 - Tích cực mức LOW
#define IR_SLOT_1_PIN   32
#define IR_SLOT_2_PIN   33
#define IR_SLOT_3_PIN   27
#define IR_SLOT_4_PIN   14

// Ngoại vi mở rộng: LDR, LED chiếu sáng, Báo cháy, 2 Nút nhấn thủ công
#define LDR_PIN         34  // Module LDR chân DO: Trời tối = HIGH
#define STREET_LED_PIN  13  // Điều khiển 2 đèn LED chiếu sáng
#define FLAME_PIN       35  // Module cảm biến lửa chân DO: Có lửa = LOW
#define FIRE_LED_PIN    4   // Đèn LED đỏ cảnh báo cháy
#define BTN_IN_PIN      23  // Nút nhấn mở Barrier VÀO (nối GND)
#define BTN_OUT_PIN     5   // Nút nhấn mở Barrier RA (nối GND)

LiquidCrystal_I2C lcd(0x27, 20, 4);

// ================= ĐỐI TƯỢNG FIREBASE & SERVO =================
WiFiClientSecure sslClient;
using AsyncClient = AsyncClientClass;
AsyncClient aClient(sslClient);

UserAuth user_auth(API_KEY, USER_EMAIL, USER_PASSWORD);
FirebaseApp app;
RealtimeDatabase Database;

Servo servoIn;
Servo servoOut;

unsigned long servoInDetachAt = 0;
unsigned long servoOutDetachAt = 0;
const unsigned long SERVO_MOVE_TIME = 450;

// ================= BIẾN TRẠNG THÁI HỆ THỐNG =================
bool firebaseStarted = false;

const unsigned long MIN_OPEN_TIME = 2000;
const unsigned long CLEAR_TIME    = 2000;

String bootId;
Preferences receiptStorage;
bool receiptStorageReady = false;

struct GateSync {
  const char *cmdPath;
  const char *syncPath;
  const char *syncTask;
  bool open = false;
  bool vehicle = false;
  String approachId;
  unsigned long approachNumber = 0;
  unsigned long openedAt = 0;
  unsigned long lastOccupiedAt = 0;
  String commandId;
  const char *result = "";
  bool dirty = true;
  bool inFlight = false;
  unsigned long lastPublish = 0;
  unsigned long retryAt = 0;
  String pendingReceipt;
  bool receiptInFlight = false;
  unsigned long receiptAttempt = 0;

  GateSync(const char *cmdPath, const char *syncPath, const char *syncTask)
    : cmdPath(cmdPath), syncPath(syncPath), syncTask(syncTask) {}
};

GateSync syncIn{"/parking/barriers/in/command", "/parking/barriers/in/sync", "syncIn"};
GateSync syncOut{"/parking/barriers/out/command", "/parking/barriers/out/sync", "syncOut"};
const unsigned long SYNC_INTERVAL = 3000;
bool pollInFlight[3] = {false, false, false}; // [0]: cmdIn, [1]: cmdOut, [2]: fireAlarm
String rfidLine;

// Trạng thái 4 chỗ đỗ
bool slotOccupied[4] = {false, false, false, false};
bool slotsDirty = true;
bool slotsInFlight = false;
unsigned long lastSlotPublish = 0;
unsigned long slotRetryAt = 0;
unsigned long lastSlotCheckTime = 0;
unsigned long lastCommandPollTime = 0;
unsigned long lastLcdUpdateTime = 0;

// Trạng thái Báo cháy & Nút nhấn
bool fireAlarmActive = false;
bool fireDirty = true;
bool fireInFlight = false;
unsigned long lastBtnInPress = 0;
unsigned long lastBtnOutPress = 0;

String lcdAlertMsg = "San sang quet the...";
unsigned long lcdAlertExpire = 0;

// ================= KHAI BÁO HÀM =================
void processData(AsyncResult &aResult);
void publishRFIDEvent(const char *path, const char *direction, const String &uid, const String &approachId);
void moveServoSafe(Servo &srv, int pin, int angle, unsigned long &detachTimer);
void updateServoIdleDetach();
void openBarrierIn();
void closeBarrierIn();
void openBarrierOut();
void closeBarrierOut();
void handleGateAutoClose();
void handlePeripherals();
void checkParkingSlots();
void pollBarrierCommands();
void updateLCD();
void setLcdAlert(String msg, unsigned long durationMs = 3500);

bool cloudReady() {
  return WiFi.status() == WL_CONNECTED && app.ready();
}

void moveServoSafe(Servo &srv, int pin, int angle, unsigned long &detachTimer) {
  if (!srv.attached()) {
    srv.setPeriodHertz(50);
    srv.attach(pin, 600, 2300);
  }
  srv.write(angle);
  detachTimer = millis() + SERVO_MOVE_TIME;
}

void updateServoIdleDetach() {
  if (servoIn.attached() && servoInDetachAt > 0 && millis() >= servoInDetachAt) {
    servoIn.detach();
    servoInDetachAt = 0;
  }
  if (servoOut.attached() && servoOutDetachAt > 0 && millis() >= servoOutDetachAt) {
    servoOut.detach();
    servoOutDetachAt = 0;
  }
}

void publishGateState(GateSync &gate) {
  if (!cloudReady() || gate.inFlight || (gate.retryAt && static_cast<int32_t>(gate.retryAt - millis()) > 0)) return;
  if (!gate.dirty && millis() - gate.lastPublish < SYNC_INTERVAL) return;
  gate.retryAt = 0;

  gate.inFlight = true;
  gate.dirty = false;
  gate.lastPublish = millis();
  String payload = String("{\"open\":") + (gate.open ? "true" : "false") +
    ",\"vehicle\":" + (gate.vehicle ? "true" : "false") +
    ",\"approachId\":\"" + gate.approachId + "\"" +
    ",\"bootId\":\"" + bootId + "\",\"commandId\":\"" + gate.commandId +
    "\",\"result\":\"" + gate.result + "\",\"uptimeMs\":" + String(millis()) +
    ",\"updatedAt\":{\".sv\":\"timestamp\"}}";
  Database.set<object_t>(aClient, gate.syncPath, object_t(payload.c_str()), processData, gate.syncTask);
}

void publishFireState() {
  if (!cloudReady() || fireInFlight || !fireDirty) return;
  fireInFlight = true;
  fireDirty = false;
  String payload = String("{\"active\":") + (fireAlarmActive ? "true" : "false") +
                   ",\"updatedAt\":{\".sv\":\"timestamp\"}}";
  Database.set<object_t>(aClient, "/parking/fireAlarm", object_t(payload.c_str()), processData, "syncFire");
}

void publishMovementReceipt(GateSync &gate, bool entry) {
  if (!cloudReady() || !gate.pendingReceipt.length() || gate.receiptInFlight ||
      (gate.receiptAttempt && millis() - gate.receiptAttempt < 1000)) return;
  gate.receiptAttempt = millis();
  gate.receiptInFlight = true;
  String path = "/parking/pendingMovements/" + gate.pendingReceipt + "/confirmedAt";
  Database.set<object_t>(aClient, path.c_str(), object_t("{\".sv\":\"timestamp\"}"),
                         processData, entry ? "receiptIn" : "receiptOut");
}

void setup() {
  receiptStorageReady = receiptStorage.begin("parking", false);
  if (receiptStorageReady) {
    syncIn.pendingReceipt = receiptStorage.getString("receiptIn", "");
    syncOut.pendingReceipt = receiptStorage.getString("receiptOut", "");
  }
  bootId = String(esp_random(), HEX) + "-" + String(esp_random(), HEX);
  Serial.begin(115200);
  Serial2.begin(9600, SERIAL_8N1, RXD2, TXD2);

  pinMode(LED_BUILTIN_PIN, OUTPUT);
  digitalWrite(LED_BUILTIN_PIN, LOW);

  pinMode(IR_GATE_IN_PIN, INPUT_PULLUP);
  pinMode(IR_GATE_OUT_PIN, INPUT_PULLUP);
  pinMode(IR_SLOT_1_PIN, INPUT_PULLUP);
  pinMode(IR_SLOT_2_PIN, INPUT_PULLUP);
  pinMode(IR_SLOT_3_PIN, INPUT_PULLUP);
  pinMode(IR_SLOT_4_PIN, INPUT_PULLUP);

  // Cấu hình chân ngoại vi mở rộng
  pinMode(LDR_PIN, INPUT);
  pinMode(FLAME_PIN, INPUT);
  pinMode(STREET_LED_PIN, OUTPUT);
  pinMode(FIRE_LED_PIN, OUTPUT);
  digitalWrite(STREET_LED_PIN, LOW);
  digitalWrite(FIRE_LED_PIN, LOW);
  pinMode(BTN_IN_PIN, INPUT_PULLUP);
  pinMode(BTN_OUT_PIN, INPUT_PULLUP);

  Wire.begin(21, 22);
  lcd.init();
  lcd.backlight();
  lcd.setCursor(0, 0);
  lcd.print("   SMART PARKING    ");
  lcd.setCursor(0, 1);
  lcd.print("Dang ket noi WiFi...");

  ESP32PWM::allocateTimer(0);
  ESP32PWM::allocateTimer(1);
  moveServoSafe(servoIn, SERVO_IN_PIN, ANGLE_IN_CLOSE, servoInDetachAt);
  moveServoSafe(servoOut, SERVO_OUT_PIN, ANGLE_OUT_CLOSE, servoOutDetachAt);

  syncIn.vehicle = (digitalRead(IR_GATE_IN_PIN) == LOW);
  if (syncIn.vehicle) syncIn.approachId = bootId + "-" + String(++syncIn.approachNumber);
  syncOut.vehicle = (digitalRead(IR_GATE_OUT_PIN) == LOW);
  if (syncOut.vehicle) syncOut.approachId = bootId + "-" + String(++syncOut.approachNumber);

  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  WiFi.setAutoReconnect(true);

  sslClient.setInsecure();
  initializeApp(aClient, app, getAuth(user_auth), processData, "authTask");
  app.getApp<RealtimeDatabase>(Database);
  Database.url(DATABASE_URL);
}

void loop() {
  updateServoIdleDetach();
  handlePeripherals();
  app.loop();

  if (WiFi.status() != WL_CONNECTED) {
    digitalWrite(LED_BUILTIN_PIN, (millis() / 500) % 2);
  } else if (firebaseStarted) {
    digitalWrite(LED_BUILTIN_PIN, HIGH);
  }

  if (!cloudReady()) firebaseStarted = false;
  if (cloudReady() && !firebaseStarted) {
    firebaseStarted = true;
    Serial.println("Firebase da san sang!");
    setLcdAlert("He thong da san sang", 3000);

    Database.set<String>(aClient, "/devices/esp32/status", "connected", processData, "statusTask");
    syncIn.dirty = syncOut.dirty = slotsDirty = fireDirty = true;
  }

  handleGateAutoClose();

  while (Serial2.available()) {
    char byteRead = Serial2.read();
    if (byteRead == '\r') continue;
    if (byteRead != '\n') {
      if (rfidLine.length() < 32) rfidLine += byteRead;
      continue;
    }
    const bool entry = rfidLine.startsWith("IN:");
    if (entry || rfidLine.startsWith("OUT:")) {
      String uid = rfidLine.substring(entry ? 3 : 4);
      uid.trim();
      uid.toUpperCase();
      if (uid.length() && !fireAlarmActive) {
        Serial.println(String("[UART] RFID: ") + rfidLine);
        setLcdAlert(String(entry ? "VAO: " : "RA: ") + uid, 3000);
        if (cloudReady()) {
          const GateSync &gate = entry ? syncIn : syncOut;
          publishRFIDEvent(entry ? "/devices/esp32/rfid/in" : "/devices/esp32/rfid/out",
                           entry ? "in" : "out", uid, gate.vehicle && !gate.open ? gate.approachId : String(""));
        }
      }
    }
    rfidLine = "";
  }

  if (cloudReady() && millis() - lastCommandPollTime >= 250) {
    lastCommandPollTime = millis();
    pollBarrierCommands();
  }

  publishMovementReceipt(syncIn, true);
  publishMovementReceipt(syncOut, false);
  publishGateState(syncIn);
  publishGateState(syncOut);
  publishFireState();

  if (millis() - lastSlotCheckTime >= 150) {
    lastSlotCheckTime = millis();
    checkParkingSlots();
  }

  if (millis() - lastLcdUpdateTime >= 500) {
    lastLcdUpdateTime = millis();
    updateLCD();
  }
}

// ================= XỬ LÝ NGOẠI VI: LDR, BÁO CHÁY & NÚT NHẤN =================
void handlePeripherals() {
  const unsigned long now = millis();

  // 1. Cảm biến ánh sáng LDR: Trời tối (HIGH) -> bật 2 đèn LED chiếu sáng
  bool isDark = (digitalRead(LDR_PIN) == HIGH);
  digitalWrite(STREET_LED_PIN, isDark ? HIGH : LOW);

  // 2. Cảm biến báo cháy (LOW = phát hiện lửa)
  bool flameDetected = (digitalRead(FLAME_PIN) == LOW);
  if (flameDetected && !fireAlarmActive) {
    fireAlarmActive = true;
    fireDirty = true;
    Serial.println("[CANH BAO CHAY] PHAT HIEN LUA! MO VA KHOA BARRIER!");
    if (!syncIn.open) openBarrierIn();
    if (!syncOut.open) openBarrierOut();
  }

  // Duy trì đèn LED đỏ & giữ khóa vị trí mở barrier suốt thời gian báo cháy
  if (fireAlarmActive) {
    digitalWrite(FIRE_LED_PIN, HIGH);
    if (!syncIn.open) openBarrierIn();
    if (!syncOut.open) openBarrierOut();
    return;
  } else {
    digitalWrite(FIRE_LED_PIN, LOW);
  }

  // 3. Xử lý 2 nút nhấn mở barrier thủ công (chống dội phím 400ms)
  if (digitalRead(BTN_IN_PIN) == LOW && now - lastBtnInPress > 400) {
    lastBtnInPress = now;
    if (!syncIn.open) {
      Serial.println("[NUT NHAN] MO THU CONG CONG VAO");
      openBarrierIn();
    }
  }

  if (digitalRead(BTN_OUT_PIN) == LOW && now - lastBtnOutPress > 400) {
    lastBtnOutPress = now;
    if (!syncOut.open) {
      Serial.println("[NUT NHAN] MO THU CONG CONG RA");
      openBarrierOut();
    }
  }
}

// ================= LOGIC MỞ / ĐÓNG BARRIER & CẢM BIẾN IR CỔNG =================
void openBarrierIn() {
  moveServoSafe(servoIn, SERVO_IN_PIN, ANGLE_IN_OPEN, servoInDetachAt);
  syncIn.openedAt = syncIn.lastOccupiedAt = millis();
  Serial.println("[BARRIER IN] MO CONG VAO");
  if (!fireAlarmActive) setLcdAlert("MO CONG VAO -> MOI QUA", 3000);

  syncIn.open = true;
  syncIn.dirty = true;
}

void closeBarrierIn() {
  if (fireAlarmActive) return;
  moveServoSafe(servoIn, SERVO_IN_PIN, ANGLE_IN_CLOSE, servoInDetachAt);
  Serial.println("[BARRIER IN] DONG CONG VAO");
  setLcdAlert("DA DONG CONG VAO", 2000);

  syncIn.open = false;
  syncIn.dirty = true;
}

void openBarrierOut() {
  moveServoSafe(servoOut, SERVO_OUT_PIN, ANGLE_OUT_OPEN, servoOutDetachAt);
  syncOut.openedAt = syncOut.lastOccupiedAt = millis();
  Serial.println("[BARRIER OUT] MO CONG RA");
  if (!fireAlarmActive) setLcdAlert("MO CONG RA -> MOI QUA", 3000);

  syncOut.open = true;
  syncOut.dirty = true;
}

void closeBarrierOut() {
  if (fireAlarmActive) return;
  moveServoSafe(servoOut, SERVO_OUT_PIN, ANGLE_OUT_CLOSE, servoOutDetachAt);
  Serial.println("[BARRIER OUT] DONG CONG RA");
  setLcdAlert("DA DONG CONG RA", 2000);

  syncOut.open = false;
  syncOut.dirty = true;
}

void updateGate(GateSync &gate, int pin, void (*closeGate)()) {
  const unsigned long now = millis();
  const bool occupied = (digitalRead(pin) == LOW);
  if (occupied != gate.vehicle) {
    gate.vehicle = occupied;
    gate.dirty = true;
    gate.approachId = occupied && !gate.open ? bootId + "-" + String(++gate.approachNumber) : String("");
  }
  if (!gate.open || fireAlarmActive) return;

  if (occupied) {
    gate.lastOccupiedAt = now;
  } else if (now - gate.openedAt >= MIN_OPEN_TIME &&
             now - gate.lastOccupiedAt >= CLEAR_TIME) {
    closeGate();
  }
}

void handleGateAutoClose() {
  updateGate(syncIn, IR_GATE_IN_PIN, closeBarrierIn);
  updateGate(syncOut, IR_GATE_OUT_PIN, closeBarrierOut);
}

// ================= NHẬN LỆNH & TRẠNG THÁI CHÁY TỪ FIREBASE =================
void pollBarrierCommands() {
  if (!pollInFlight[0]) {
    pollInFlight[0] = true;
    Database.get(aClient, syncIn.cmdPath, processData, false, "getCmdIn");
  }
  if (!pollInFlight[1]) {
    pollInFlight[1] = true;
    Database.get(aClient, syncOut.cmdPath, processData, false, "getCmdOut");
  }
  if (fireAlarmActive && !pollInFlight[2]) {
    pollInFlight[2] = true;
    Database.get(aClient, "/parking/fireAlarm", processData, false, "getFire");
  }
}

String extractJsonString(const String &json, const String &key) {
  int start = json.indexOf("\"" + key + "\"");
  if (start < 0) return "";
  start = json.indexOf(':', start + key.length() + 2);
  if (start < 0) return "";
  do { start++; } while (start < json.length() && isspace(static_cast<unsigned char>(json[start])));
  if (json[start] != '"') return "";
  int end = json.indexOf('"', start + 1);
  return end < 0 ? "" : json.substring(start + 1, end);
}

void handleCommand(const String &payload, GateSync &gate, bool entry) {
  if (extractJsonString(payload, "bootId") != bootId) return;
  String commandId = extractJsonString(payload, "commandId");
  if (!commandId.length() || commandId == gate.commandId || gate.pendingReceipt.length()) return;
  const String eventId = extractJsonString(payload, "eventId");
  for (unsigned i = 0; i < eventId.length(); i++) {
    const char c = eventId[i];
    if (!(isalnum(static_cast<unsigned char>(c)) || c == '-')) return;
  }

  String action = extractJsonString(payload, "action");
  String deadline = extractJsonString(payload, "deadline");
  if (!deadline.length() || deadline.length() > 10) return;
  char *end;
  uint32_t expires = strtoul(deadline.c_str(), &end, 10);
  if (*end != '\0') return;

  gate.commandId = commandId;
  gate.dirty = true;
  if (static_cast<int32_t>(expires - millis()) <= 0) {
    gate.result = "expired";
    return;
  }

  if (fireAlarmActive) {
    gate.result = "blocked";
    return;
  }

  const bool occupied = (digitalRead(entry ? IR_GATE_IN_PIN : IR_GATE_OUT_PIN) == LOW);
  if (action == "open" && eventId.length() &&
      (!occupied || gate.open || !gate.approachId.length() ||
       extractJsonString(payload, "approachId") != gate.approachId)) {
    gate.result = "noVehicle";
    return;
  }

  if (action == "close" && occupied) {
    gate.result = "blocked";
    return;
  }

  if (action == "open") {
    if (entry) openBarrierIn();
    else openBarrierOut();
  } else if (action == "close") {
    if (entry) closeBarrierIn();
    else closeBarrierOut();
  } else {
    gate.result = "invalid";
    return;
  }

  gate.result = "applied";
  if (action == "open" && eventId.length()) {
    gate.pendingReceipt = eventId;
    if (receiptStorageReady) receiptStorage.putString(entry ? "receiptIn" : "receiptOut", eventId);
    gate.receiptAttempt = 0;
  }
}

void checkParkingSlots() {
  const int pins[4] = {IR_SLOT_1_PIN, IR_SLOT_2_PIN, IR_SLOT_3_PIN, IR_SLOT_4_PIN};
  for (int i = 0; i < 4; i++) {
    bool occupied = (digitalRead(pins[i]) == LOW);
    if (occupied != slotOccupied[i]) slotsDirty = true;
    slotOccupied[i] = occupied;
  }

  if (!cloudReady() || slotsInFlight || (slotRetryAt && static_cast<int32_t>(slotRetryAt - millis()) > 0)) return;
  if (!slotsDirty && millis() - lastSlotPublish < 10000) return;
  slotRetryAt = 0;
  slotsDirty = false;
  slotsInFlight = true;
  lastSlotPublish = millis();
  String payload = "{\"slot1\":" + String(slotOccupied[0] ? "true" : "false") +
                   ",\"slot2\":" + String(slotOccupied[1] ? "true" : "false") +
                   ",\"slot3\":" + String(slotOccupied[2] ? "true" : "false") +
                   ",\"slot4\":" + String(slotOccupied[3] ? "true" : "false") + "}";
  Database.set<object_t>(aClient, "/parking/slots", object_t(payload.c_str()), processData, "updateSlots");
}

void setLcdAlert(String msg, unsigned long durationMs) {
  lcdAlertMsg = msg;
  lcdAlertExpire = millis() + durationMs;
}

void updateLCD() {
  if (fireAlarmActive) {
    lcd.setCursor(0, 0);
    lcd.print("!! CANH BAO CHAY !! ");
    lcd.setCursor(0, 1);
    lcd.print("MO KHOA TAT CA CONG ");
    lcd.setCursor(0, 2);
    lcd.print("DI CHUYEN KHOI BAI  ");
    lcd.setCursor(0, 3);
    lcd.print("CHO XAC NHAN AN TOAN");
    return;
  }

  lcd.setCursor(0, 0);
  String line0 = "  TRANG THAI O DO  ";
  while (line0.length() < 20) line0 += " ";
  lcd.print(line0.substring(0, 20));

  lcd.setCursor(0, 1);
  String line1 = String("P1:") + (slotOccupied[0] ? "CO XE " : "TRONG ") +
                 " P2:" + (slotOccupied[1] ? "CO XE" : "TRONG");
  while (line1.length() < 20) line1 += " ";
  lcd.print(line1.substring(0, 20));

  lcd.setCursor(0, 2);
  String line2 = String("P3:") + (slotOccupied[2] ? "CO XE " : "TRONG ") +
                 " P4:" + (slotOccupied[3] ? "CO XE" : "TRONG");
  while (line2.length() < 20) line2 += " ";
  lcd.print(line2.substring(0, 20));

  lcd.setCursor(0, 3);
  String line3;
  if (millis() < lcdAlertExpire) {
    line3 = lcdAlertMsg;
  } else {
    line3 = String("VAO:") + (syncIn.open ? "MO  " : "DONG") +
            " | RA:" + (syncOut.open ? "MO  " : "DONG");
  }
  while (line3.length() < 20) line3 += " ";
  lcd.print(line3.substring(0, 20));
}

void publishRFIDEvent(const char *path, const char *direction, const String &uid, const String &approachId) {
  String eventId = bootId + "-" + String(millis()) + "-" + String(esp_random(), HEX);
  String payload =
    String("{\"eventId\":\"") + eventId +
    "\",\"approachId\":\"" + approachId +
    "\",\"direction\":\"" + direction +
    "\",\"uid\":\"" + uid +
    "\",\"timestamp\":" + String(millis()) + ",\"receivedAt\":{\".sv\":\"timestamp\"}}";

  Database.set<object_t>(aClient, path, object_t(payload.c_str()), processData, "rfidPushTask");
}

void processData(AsyncResult &aResult) {
  if (!aResult.isResult()) return;

  const String task = aResult.uid();
  const bool error = aResult.isError();
  if (!error && !aResult.available()) return;

  if (task == "receiptIn" || task == "receiptOut") {
    GateSync &gate = task == "receiptIn" ? syncIn : syncOut;
    gate.receiptInFlight = false;
    if (!error) {
      if (receiptStorageReady) receiptStorage.remove(task == "receiptIn" ? "receiptIn" : "receiptOut");
      gate.pendingReceipt = "";
    }
  } else if (task == "syncIn" || task == "syncOut") {
    GateSync &gate = task == "syncIn" ? syncIn : syncOut;
    gate.inFlight = false;
    if (error) {
      gate.dirty = true;
      gate.retryAt = millis() + 1000;
    }
  } else if (task == "syncFire") {
    fireInFlight = false;
    if (error) fireDirty = true;
  } else if (task == "updateSlots") {
    slotsInFlight = false;
    if (error) {
      slotsDirty = true;
      slotRetryAt = millis() + 1000;
    }
  } else if (task == "getCmdIn" || task == "getCmdOut") {
    const bool entry = task == "getCmdIn";
    pollInFlight[entry ? 0 : 1] = false;
    if (!error && cloudReady()) handleCommand(aResult.c_str(), entry ? syncIn : syncOut, entry);
  } else if (task == "getFire") {
    pollInFlight[2] = false;
    if (!error && cloudReady()) {
      String res = aResult.c_str();
      if (res.indexOf("\"active\":false") >= 0 && digitalRead(FLAME_PIN) == HIGH) {
        fireAlarmActive = false;
        digitalWrite(FIRE_LED_PIN, LOW);
        closeBarrierIn();
        closeBarrierOut();
        setLcdAlert("DA HET BAO CHAY", 3000);
        Serial.println("[BAO CHAY] DA XAC NHAN HET CHAY -> HOAT DONG BINH THUONG");
      }
    }
  }

  if (error) {
    Serial.printf("[FIREBASE LOI] Task: %s | Code: %d | Msg: %s\n",
                  task.c_str(), aResult.error().code(), aResult.error().message().c_str());
  }
}