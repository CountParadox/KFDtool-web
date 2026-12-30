// Stands in for TI's MSP430 headers, driver library and USB stack, so that the KFD100's own
// firmware sources compile to WebAssembly unchanged. kfd100.mjs plays the hardware.
#pragma once
#include <stdint.h>
#include <stddef.h>
#define __interrupt
#define TRUE 1
#define FALSE 0
#define IMPORT(name) __attribute__((import_module("chip"), import_name(#name)))

/* time passes only in these calls */
IMPORT(delay) void __delay_cycles(uint32_t cycles);
IMPORT(wait) void sim_wait(void);
IMPORT(pin_read) int sim_pin_read(int port, int pin);
IMPORT(pin_write) void sim_pin_write(int port, int pins, int level); // level 2 toggles
IMPORT(pin_interrupt) void sim_pin_interrupt(int port, int pins, int what); // 0 off, 1 on, 2 clear
IMPORT(receive) int cdcReceiveDataInBuffer(uint8_t *into, uint16_t size, uint8_t interface);
IMPORT(send) int cdcSendDataWaitTilDone(uint8_t *data, uint16_t size, uint8_t interface, uint32_t timeout);
IMPORT(send_later) int cdcSendDataInBackground(uint8_t *data, uint16_t size, uint8_t interface, uint32_t timeout);

/* The firmware waits with an empty loop for an interrupt to change busySending. The build
   turns that name into (*sim_busy()), so that time passes there too. */
extern uint16_t *sim_busy(void);

extern volatile uint16_t TA0CTL, TA0CCTL0;
#define TASSEL_2 0x0200
#define MC_1 0x0010
#define TACLR 0x0004
#define CCIE 0x0010
#define TIMER_A0_BASE 0
#define TIMER_A_CAPTURECOMPARE_REGISTER_0 0
void Timer_A_setCompareValue(int base, int reg, uint16_t value);
void Timer_A_stop(int base);

enum { GPIO_PORT_P1 = 1, GPIO_PORT_P2, GPIO_PORT_P3, GPIO_PORT_P4, GPIO_PORT_P5, GPIO_PORT_P6, GPIO_PORT_P7, GPIO_PORT_P8, GPIO_PORT_PJ };
enum { GPIO_PIN0 = 1, GPIO_PIN1 = 2, GPIO_PIN2 = 4, GPIO_PIN3 = 8, GPIO_PIN4 = 16, GPIO_PIN5 = 32, GPIO_PIN6 = 64, GPIO_PIN7 = 128 };
#define GPIO_INPUT_PIN_LOW 0
#define GPIO_INPUT_PIN_HIGH 1
#define GPIO_getInputPinValue sim_pin_read
#define GPIO_setOutputHighOnPin(port, pins) sim_pin_write(port, pins, 1)
#define GPIO_setOutputLowOnPin(port, pins) sim_pin_write(port, pins, 0)
#define GPIO_toggleOutputOnPin(port, pins) sim_pin_write(port, pins, 2)
#define GPIO_enableInterrupt(port, pins) sim_pin_interrupt(port, pins, 1)
#define GPIO_disableInterrupt(port, pins) sim_pin_interrupt(port, pins, 0)
#define GPIO_clearInterrupt(port, pins) sim_pin_interrupt(port, pins, 2)
#define GPIO_selectInterruptEdge(...) ((void)0)
#define GPIO_setAsOutputPin(...) ((void)0)
#define GPIO_setAsInputPinWithPullUpResistor(...) ((void)0)
#define GPIO_setAsPeripheralModuleFunctionInputPin(...) ((void)0)
#define GPIO_setAsPeripheralModuleFunctionOutputPin(...) ((void)0)
#define PMM_setVCore(...) ((void)0)
#define UCS_turnOnXT2(...) ((void)0)
#define UCS_initClockSignal(...) ((void)0)
#define WDT_A_hold(...) ((void)0)
#define __enable_interrupt() ((void)0)
#define __disable_interrupt() ((void)0)
extern uint16_t PMMCTL0;
#define PMMPW 0xa500
#define PMMSWBOR 4

#define TLV_TAG_DIERECORD 8
void TLV_getInfo(int tag, int instance, uint8_t *length, uint16_t **address);
#define STATUS_FAIL 0
#define FlashCtl_eraseSegment(at) __builtin_memset(at, 0xff, 128)
#define FlashCtl_performEraseCheck(...) 1
#define FlashCtl_write8(from, to, size) __builtin_memcpy(to, from, size)

#define CDC0_INTFNUM 0
#define USB_setup(...) ((void)0)
#define USB_disconnect() ((void)0)
#define USB_disable() ((void)0)
