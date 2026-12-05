#include <SPI.h>
#include <MFRC522.h>
#include <SoftwareSerial.h>

// ================= ĐẦU ĐỌC 1: CỔNG VÀO (SPI CỨNG) =================
#define IN_SS   10
#define IN_RST  9
MFRC522 rfidIn(IN_SS, IN_RST);

// ================= ĐẦU ĐỌC 2: CỔNG RA (TÁCH RIÊNG CHÂN) =================
#define OUT_SS   8
#define OUT_SCK  7
#define OUT_MOSI 6
#define OUT_MISO 5
#define OUT_RST  4

// ================= UART SANG ESP32 =================
SoftwareSerial espSerial(2, 3); // Pin 3 (TX) -> GPIO 16 (RX2) ESP32

String lastUidIn = "", lastUidOut = "";
unsigned long lastTimeIn = 0, lastTimeOut = 0;

// --- Hàm giao tiếp SPI mềm độc lập cho đầu đọc OUT ---
byte softSpiTransfer(byte data) {
  byte reply = 0;
  for (int i = 7; i >= 0; i--) {
    digitalWrite(OUT_MOSI, (data & (1 << i)) ? HIGH : LOW);
    delayMicroseconds(2);
    digitalWrite(OUT_SCK, HIGH);
    delayMicroseconds(2);
    if (digitalRead(OUT_MISO)) reply |= (1 << i);
    digitalWrite(OUT_SCK, LOW);
    delayMicroseconds(2);
  }
  return reply;
}

void outWriteReg(byte reg, byte val) {
  digitalWrite(OUT_SS, LOW);
  softSpiTransfer((reg << 1) & 0x7E);
  softSpiTransfer(val);
  digitalWrite(OUT_SS, HIGH);
}

byte outReadReg(byte reg) {
  digitalWrite(OUT_SS, LOW);
  softSpiTransfer(((reg << 1) & 0x7E) | 0x80);
  byte val = softSpiTransfer(0x00);
  digitalWrite(OUT_SS, HIGH);
  return val;
}

void outSetBitMask(byte reg, byte mask) {
  outWriteReg(reg, outReadReg(reg) | mask);
}

void outClearBitMask(byte reg, byte mask) {
  outWriteReg(reg, outReadReg(reg) & (~mask));
}

void initReaderOut() {
  pinMode(OUT_SS, OUTPUT);
  pinMode(OUT_SCK, OUTPUT);
  pinMode(OUT_MOSI, OUTPUT);
  pinMode(OUT_MISO, INPUT);
  pinMode(OUT_RST, OUTPUT);

  digitalWrite(OUT_SS, HIGH);
  digitalWrite(OUT_SCK, LOW);
  digitalWrite(OUT_RST, LOW);
  delay(20);
  digitalWrite(OUT_RST, HIGH);
  delay(50);

  outWriteReg(0x01, 0x0F); // SoftReset
  delay(50);
  outWriteReg(0x2A, 0x8D); // TModeReg
  outWriteReg(0x2B, 0x3E); // TPrescalerReg
  outWriteReg(0x2D, 30);   // TReloadRegL
  outWriteReg(0x2C, 0);    // TReloadRegH
  outWriteReg(0x15, 0x40); // TxASKReg (100% ASK)
  outWriteReg(0x11, 0x3D); // ModeReg
  outSetBitMask(0x14, 0x03); // Bật ăng-ten TxControlReg
}

String readReaderOut() {
  outWriteReg(0x0D, 0x07); // BitFramingReg: 7 bits
  outWriteReg(0x01, 0x00); // Idle
  outWriteReg(0x04, 0x7F); // Clear IRQ
  outSetBitMask(0x0A, 0x80); // Flush FIFO
  outWriteReg(0x09, 0x26); // PICC_CMD_REQA
  outWriteReg(0x01, 0x0C); // Transceive
  outSetBitMask(0x0D, 0x80); // StartSend

  delay(10);
  byte irq = outReadReg(0x04);
  if (!(irq & 0x30) || (outReadReg(0x06) & 0x1B)) return "";

  // Anti-collision lấy 4 byte UID
  outWriteReg(0x0D, 0x00);
  outWriteReg(0x01, 0x00);
  outWriteReg(0x04, 0x7F);
  outSetBitMask(0x0A, 0x80);
  outWriteReg(0x09, 0x93); // SEL_CL1
  outWriteReg(0x09, 0x20); // NVB
  outWriteReg(0x01, 0x0C);
  outSetBitMask(0x0D, 0x80);

  delay(10);
  if (outReadReg(0x0A) < 5) return "";

  String uid = "";
  for (int i = 0; i < 4; i++) {
    byte b = outReadReg(0x09);
    if (b < 0x10) uid += "0";
    uid += String(b, HEX);
  }
  uid.toUpperCase();
  return uid;
}

void setup() {
  Serial.begin(9600);
  espSerial.begin(9600);
  delay(300);

  Serial.println("\n=== KHOI DONG 2 DAU DOC RFID TACH RIENG CHAN ===");

  // 1. Khởi tạo đầu đọc IN
  SPI.begin();
  rfidIn.PCD_Init();
  byte verIn = rfidIn.PCD_ReadRegister(rfidIn.VersionReg);
  Serial.print("[1] Cong VAO (IN)  - Chan 10..13,9 : 0x");
  Serial.print(verIn, HEX);
  Serial.println((verIn == 0x91 || verIn == 0x92) ? " -> OK" : " -> LOI!");

  // 2. Khởi tạo đầu đọc OUT
  initReaderOut();
  byte verOut = outReadReg(0x37);
  Serial.print("[2] Cong RA  (OUT) - Chan 4..8     : 0x");
  Serial.print(verOut, HEX);
  Serial.println((verOut == 0x91 || verOut == 0x92) ? " -> OK" : " -> LOI!");
}

void loop() {
  // Đọc cổng VÀO
  if (rfidIn.PICC_IsNewCardPresent() && rfidIn.PICC_ReadCardSerial()) {
    String uidIn = "";
    for (byte i = 0; i < rfidIn.uid.size; i++) {
      if (rfidIn.uid.uidByte[i] < 0x10) uidIn += "0";
      uidIn += String(rfidIn.uid.uidByte[i], HEX);
    }
    uidIn.toUpperCase();
    rfidIn.PICC_HaltA();
    rfidIn.PCD_StopCrypto1();

    if (uidIn != lastUidIn || millis() - lastTimeIn > 2500) {
      lastUidIn = uidIn;
      lastTimeIn = millis();
      espSerial.println("IN:" + uidIn);
      Serial.println(">>> [CONG VAO - IN] UID: " + uidIn + " -> Da gui ESP32");
    }
  }

  // Đọc cổng RA
  String uidOut = readReaderOut();
  if (uidOut != "" && (uidOut != lastUidOut || millis() - lastTimeOut > 2500)) {
    lastUidOut = uidOut;
    lastTimeOut = millis();
    espSerial.println("OUT:" + uidOut);
    Serial.println(">>> [CONG RA - OUT] UID: " + uidOut + " -> Da gui ESP32");
  }

  delay(30);
}