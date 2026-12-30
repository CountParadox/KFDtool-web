#include "shim.h"

volatile uint16_t TA0CTL, TA0CCTL0;
uint16_t PMMCTL0;
static uint16_t compare, busy;
static int in_interrupt, started;

void Timer_A_setCompareValue(int base, int reg, uint16_t value) { compare = value; }
void Timer_A_stop(int base) { TA0CTL &= ~MC_1; }

uint16_t *sim_busy(void)
{
    if (busy && !in_interrupt) sim_wait();
    return &busy;
}

void TLV_getInfo(int tag, int instance, uint8_t *length, uint16_t **address)
{
    static uint16_t record[5] = { 0x2211, 0x4433, 0x6655, 0x8877, 0xaa99 };
    *length = 10;
    *address = record;
}

void *memset(void *to, int value, size_t size) { for (uint8_t *p = to; size--;) *p++ = value; return to; }
void *memcpy(void *to, const void *from, size_t size) { for (size_t i = 0; i < size; i++) ((uint8_t *)to)[i] = ((const uint8_t *)from)[i]; return to; }

/* The simulator leaves main() while nothing happens and enters it again later. Everything the
   firmware remembers between rounds of its main loop is global, so only the setup is skipped. */
void halInit(void); void spConnect(void); void twiInit(void); void kfd_main(void);
void first_halInit(void) { if (!started) halInit(); }
void first_spConnect(void) { if (!started) spConnect(); }
void first_twiInit(void) { if (!started) twiInit(); started = 1; }

/* called by kfd100.mjs */
void Port_1(void); void TIMER0_A0_ISR(void);
void run(void) { kfd_main(); }
void pin_interrupt(void) { in_interrupt = 1; Port_1(); in_interrupt = 0; }
void timer_interrupt(void) { in_interrupt = 1; TIMER0_A0_ISR(); in_interrupt = 0; }
int timer_period(void) { return (TA0CTL & MC_1) && (TA0CCTL0 & CCIE) ? compare + 1 : 0; }
int timer_cleared(void) { int was = TA0CTL & TACLR; TA0CTL &= ~TACLR; return was; }
