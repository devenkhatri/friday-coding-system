# Regenerates the voice fixtures with the Windows speech voices.
#
# Chromium plays one of these WAV files as the microphone
# (--use-file-for-fake-audio-capture), so the format has to be exactly what a
# real microphone would produce: mono, 16-bit PCM, 16 kHz. Whisper resamples to
# 16 kHz anyway, so recording at a higher rate would only make the files bigger.
#
# The voices carry the roles: Microsoft David is the person, Microsoft Zira is
# Friday. That is what makes echo.wav a real echo test - the words Friday says
# come back through the microphone in a different voice from the person's.
#
# Run from anywhere:  powershell -ExecutionPolicy Bypass -File make-fixtures.ps1

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('friday-voice-fixtures-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null

$RATE = 16000
$PERSON = 'Microsoft David Desktop'
$FRIDAY = 'Microsoft Zira Desktop'

# One sentence in one voice, straight to a WAV in the fixture format.
function Export-Speech([string]$voice, [string]$text, [string]$path) {
  $synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
  try {
    $synth.SelectVoice($voice)
    $fmt = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(
      $RATE,
      [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,
      [System.Speech.AudioFormat.AudioChannel]::Mono)
    $synth.SetOutputToWaveFile($path, $fmt)
    $synth.Speak($text)
    $synth.SetOutputToNull()
  } finally {
    $synth.Dispose()
  }
}

# The samples of a WAV written above, without its header, so several can be
# joined with exact silences between them.
function Read-Pcm([string]$path) {
  $bytes = [System.IO.File]::ReadAllBytes($path)
  $pos = 12  # past "RIFF" + size + "WAVE"
  while ($pos -lt $bytes.Length) {
    $id = [System.Text.Encoding]::ASCII.GetString($bytes, $pos, 4)
    $size = [BitConverter]::ToUInt32($bytes, $pos + 4)
    if ($id -eq 'data') {
      $out = New-Object byte[] $size
      [Array]::Copy($bytes, $pos + 8, $out, 0, $size)
      return $out
    }
    $pos += 8 + $size + ($size % 2)
  }
  throw "no data chunk in $path"
}

function Write-Wav([string]$path, [byte[]]$pcm) {
  $fs = [System.IO.File]::Create($path)
  $w = New-Object System.IO.BinaryWriter($fs)
  try {
    $w.Write([System.Text.Encoding]::ASCII.GetBytes('RIFF'))
    $w.Write([uint32](36 + $pcm.Length))
    $w.Write([System.Text.Encoding]::ASCII.GetBytes('WAVEfmt '))
    $w.Write([uint32]16)
    $w.Write([uint16]1)            # PCM
    $w.Write([uint16]1)            # mono
    $w.Write([uint32]$RATE)
    $w.Write([uint32]($RATE * 2))  # byte rate
    $w.Write([uint16]2)            # block align
    $w.Write([uint16]16)           # bits per sample
    $w.Write([System.Text.Encoding]::ASCII.GetBytes('data'))
    $w.Write([uint32]$pcm.Length)
    $w.Write($pcm)
  } finally {
    $w.Dispose(); $fs.Dispose()
  }
}

# Every fixture opens with a second and a half of silence. The engine acquires
# the microphone the moment the model has finished loading and Chromium starts
# the file at its first sample, so without that pad the first word would land
# before the voice detector had seen a frame.
$acc = New-Object System.Collections.Generic.List[byte]
$clips = 0

function Add-Silence([int]$ms) {
  $script:acc.AddRange([byte[]](New-Object byte[] ([int]($RATE * 2 * $ms / 1000))))
}

function Add-Clip([string]$voice, [string]$text) {
  $script:clips++
  $p = Join-Path $tmp ("clip$script:clips.wav")
  Export-Speech $voice $text $p
  $script:acc.AddRange([byte[]](Read-Pcm $p))
}

function Save-Fixture([string]$name) {
  $out = Join-Path $here $name
  Write-Wav $out $script:acc.ToArray()
  $secs = [math]::Round($script:acc.Count / ($RATE * 2.0), 2)
  Write-Host ("{0}: {1}s, {2} KB" -f $name, $secs, [math]::Round((Get-Item $out).Length / 1KB))
  $script:acc.Clear()
  Add-Silence 1500
}

Add-Silence 1500

# 1. A plain request, nothing else in the audio.
Add-Clip $PERSON 'Open the task board.'
Save-Fixture 'request.wav'

# 2. The wake word and the request in one breath.
Add-Clip $PERSON 'Hey Friday, what is waiting on me?'
Save-Fixture 'wake-request.wav'

# 3. A whole loop: the person asks for something, Friday's answer comes back
#    through the microphone, and the person speaks again. The person's two
#    sentences are turns; Friday's is not. The request comes first because the
#    echo guard can only work from something Friday has actually said - a
#    recording of Friday's voice with no turn before it tests nothing.
Add-Clip $PERSON 'Open the task board.'
Add-Silence 1000
Add-Clip $FRIDAY 'You are on the task board, nothing is running.'
Add-Silence 1000
Add-Clip $PERSON 'Move it to backlog.'
Save-Fixture 'echo.wav'

# 4. A room with a conversation in it that has nothing to do with Friday.
#    Nothing here should ever reach the brain.
$background = @(
  'The recipe calls for two cups of flour and a teaspoon of salt.',
  'I told her the train leaves at a quarter past seven from the north platform.',
  'We should paint the kitchen before the weather turns cold again.',
  'He never returned the ladder he borrowed last summer.',
  'The neighbours are getting a new fence along the back garden.',
  'She said the film was far too long but the music was lovely.',
  'Remember to take the recycling out before Thursday morning.',
  'My brother is driving up from the coast with the dog in the back.'
)
foreach ($s in $background) {
  Add-Clip $PERSON $s
  Add-Silence 600
}
Save-Fixture 'background.wav'

Remove-Item -Recurse -Force $tmp
