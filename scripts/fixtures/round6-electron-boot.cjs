// Environment control: no application source, IPC, UI assertions or network.
const {app}=require('electron')
app.setPath('userData',process.argv[2])
app.disableHardwareAcceleration()
app.whenReady().then(()=>{console.log('ELECTRON_READY');app.exit(0)})
