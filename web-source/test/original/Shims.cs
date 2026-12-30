// Stand-ins so that the original KFDtool code runs here unchanged: a logger that
// does nothing, and a "serial port" that is really a TCP connection to the simulator.
using System;
using System.Collections.Generic;
using System.IO.Ports;
using System.Net.Sockets;
using System.Threading;

namespace NLog
{
    public class Logger
    {
        public void Trace(string m, params object[] a) { }
        public void Debug(string m, params object[] a) { }
        public void Info(string m, params object[] a) { }
        public void Warn(string m, params object[] a) { }
        public void Error(string m, params object[] a) { }
    }
    public static class LogManager { public static Logger GetCurrentClassLogger() { return new Logger(); } }
}

namespace KFDtool.Adapter.Protocol.Serial
{
    public class SerialPort
    {
        TcpClient client; readonly Queue<byte> buffer = new Queue<byte>();
        public string PortName { get; set; }
        public int BaudRate { get; set; }
        public Parity Parity { get; set; }
        public int DataBits { get; set; }
        public StopBits StopBits { get; set; }
        public event SerialDataReceivedEventHandler DataReceived;
        public bool IsOpen { get { return client != null; } }
        public int BytesToRead { get { lock (buffer) return buffer.Count; } }
        public void Open()
        {
            client = new TcpClient("127.0.0.1", int.Parse(PortName.Substring(3)));
            client.NoDelay = true;
            var stream = client.GetStream();
            new Thread(() =>
            {
                var chunk = new byte[4096];
                try
                {
                    int n;
                    while ((n = stream.Read(chunk, 0, chunk.Length)) > 0)
                    {
                        lock (buffer) for (int i = 0; i < n; i++) buffer.Enqueue(chunk[i]);
                        DataReceived(this, null);
                    }
                }
                catch (Exception) { }
            }) { IsBackground = true }.Start();
        }
        public void Close() { if (client != null) client.Close(); client = null; }
        public int ReadByte() { lock (buffer) return buffer.Count > 0 ? buffer.Dequeue() : -1; }
        public int Read(byte[] into, int offset, int count)
        {
            lock (buffer)
            {
                int n = Math.Min(count, buffer.Count);
                for (int i = 0; i < n; i++) into[offset + i] = buffer.Dequeue();
                return n;
            }
        }
        public void Write(byte[] data, int offset, int count) { client.GetStream().Write(data, offset, count); }
    }
}
